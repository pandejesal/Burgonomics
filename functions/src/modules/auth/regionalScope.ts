import { db } from "../../core/firebase";

/**
 * Server-side source of truth for a `regional_manager`'s branch scope.
 *
 * The Firestore rules gate regional reads on `admins/{uid}.branchIds`
 * (`regionalOrderRead`), so that list must describe the branches the operator
 * is actually responsible for. Only `cityIds` is an intent the brand states;
 * `branchIds` is derived from it by looking up `branches` documents whose
 * `city` field matches. A client that sends its own `branchIds` (the partner UI
 * used to hardcode `['branch_surat_01']`) can therefore no longer disagree with
 * the registry: the request's branch list is ignored for this role.
 *
 * Everything here fails closed. An empty/unknown city set resolves to no
 * branches, and a read failure raises a typed 503 rather than minting a scope
 * that was never verified.
 */

/** Firestore caps an `in` filter at 10 values, so larger city sets are chunked. */
export const CITY_QUERY_CHUNK_SIZE = 10;

export const REGIONAL_BRANCH_SCOPE_CONTRADICTION = "REGIONAL_BRANCH_SCOPE_CONTRADICTION";
export const REGIONAL_BRANCH_SCOPE_UNAVAILABLE = "REGIONAL_BRANCH_SCOPE_UNAVAILABLE";

export interface RegionalScopeError extends Error {
  statusCode: number;
  code: string;
}

/** Plain Error carrying the HTTP status + machine code the route surfaces. */
function regionalScopeError(message: string, code: string, statusCode: number): RegionalScopeError {
  const error = new Error(message) as RegionalScopeError;
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

/**
 * Trimmed, non-empty, de-duplicated strings, first-seen order preserved.
 * A blank id cannot name anything, so it is dropped rather than carried into a
 * claim list where it would silently expand nothing.
 */
export function normalizeScopeIds(values: readonly (string | null | undefined)[] | undefined): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  if (!Array.isArray(values)) return normalized;
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/** Splits values into consecutive chunks of at most `size`. */
export function chunkValues<T>(values: readonly T[], size: number): T[][] {
  if (size <= 0) throw new Error("chunkValues requires a positive chunk size");
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

export interface BranchCityRow {
  readonly id: string;
  readonly city?: unknown;
  readonly cityId?: unknown;
}

/**
 * Pure: document ids of the branches located in any of `cityIds`.
 *
 * City names are compared after trimming (Firestore `in` is an exact match, so
 * casing must already agree; a differently-cased city is an unmapped city and
 * contribution is none). The result is de-duplicated and sorted, which keeps
 * the minted claim list stable across runs and diffable in the backfill.
 */
export function branchIdsForCities(
  branches: readonly BranchCityRow[],
  cityIds: readonly string[]
): string[] {
  const wanted = new Set(normalizeScopeIds(cityIds));
  if (wanted.size === 0) return [];
  const ids = new Set<string>();
  for (const branch of branches) {
    if (!branch || typeof branch.id !== "string" || !branch.id) continue;
    const rowCity = typeof branch.city === "string" ? branch.city : branch.cityId;
    if (typeof rowCity !== "string") continue;
    if (wanted.has(rowCity.trim())) ids.add(branch.id);
  }
  return Array.from(ids).sort();
}

/**
 * Reads the branch ids for `cityIds` (chunked at 10 per query).
 *
 * A read failure is NOT reported as "no branches": that would silently strip a
 * regional manager's access and look like a successful role edit. It throws a
 * 503 instead, and the caller writes no claims.
 */
export async function resolveBranchIdsForCities(cityIds: readonly string[]): Promise<string[]> {
  const wanted = normalizeScopeIds(cityIds);
  if (wanted.length === 0) return [];

  const resolved: string[] = [];
  for (const chunk of chunkValues(wanted, CITY_QUERY_CHUNK_SIZE)) {
    let snapshot: any;
    try {
      snapshot = await db.collection("branches").where("city", "in", chunk).get();
    } catch (err) {
      console.warn(
        "[Auth] regional branch scope lookup failed:",
        (err as { message?: string } | null)?.message || err
      );
      throw regionalScopeError(
        "We couldn't verify this regional manager's branches just now — please retry.",
        REGIONAL_BRANCH_SCOPE_UNAVAILABLE,
        503
      );
    }
    const docs = Array.isArray(snapshot?.docs) ? snapshot.docs : [];
    for (const doc of docs) {
      const branchId = typeof doc?.id === "string" ? doc.id : "";
      if (branchId) resolved.push(branchId);
    }
  }
  return Array.from(new Set(resolved)).sort();
}

export interface RegionalManagerScopeInput {
  /** Cities the brand assigned. This is the only scope input taken as truth. */
  cityIds: readonly string[];
  /**
   * Branch list the request carried. Ignored for the derived set; used only to
   * detect a contradictory request (branches named for cities that map to no
   * branch at all), which is refused rather than silently discarded.
   */
  requestedBranchIds?: readonly string[];
}

/**
 * Effective `branchIds` for a `regional_manager`: the branches whose city is in
 * `cityIds`. Fail-closed by construction:
 *
 * - no cityIds (or no branch in those cities) → `[]`;
 * - and if the request ALSO named branches in that same call, the request is
 *   contradictory (the client believes in a scope the server cannot derive),
 *   so a typed 400 is raised instead of provisioning a scope the rules will
 *   then fail to match.
 */
export async function resolveRegionalManagerBranchIds(
  input: RegionalManagerScopeInput
): Promise<string[]> {
  const derived = await resolveBranchIdsForCities(input.cityIds);
  const requested = normalizeScopeIds(input.requestedBranchIds);
  if (derived.length === 0 && requested.length > 0) {
    throw regionalScopeError(
      "A regional manager's branches are derived from their cities, but these cities map to no " +
        "branch. Assign a city that has branches (or clear branchIds) before provisioning.",
      REGIONAL_BRANCH_SCOPE_CONTRADICTION,
      400
    );
  }
  return derived;
}
