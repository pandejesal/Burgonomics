/**
 * Shared Firestore / gRPC status classification for datastore-fault handling.
 *
 * Permanent codes — INVALID_ARGUMENT (3), PERMISSION_DENIED (7),
 * FAILED_PRECONDITION (9), UNAUTHENTICATED (16) — cannot succeed on retry and
 * require an operator/deployment fix (rules, index, or credentials).
 */
const PERMANENT_FIRESTORE_CODES: ReadonlySet<number> = new Set([3, 7, 9, 16]);

const FIRESTORE_CODE_ALIASES: ReadonlyMap<string, number> = new Map([
  ["invalid-argument", 3],
  ["permission-denied", 7],
  ["failed-precondition", 9],
  ["unauthenticated", 16],
]);

export interface ClassifiedFirestoreError {
  code: number | string | null;
  permanent: boolean;
}

/** Extract error code and classify whether it is a permanent Firestore rules/index/auth fault. */
export function classifyFirestoreError(err: unknown): ClassifiedFirestoreError {
  const raw = (err as { code?: unknown } | null | undefined)?.code;
  if (raw !== null && raw !== undefined && raw !== "") {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) {
      return {
        code: numeric,
        permanent: PERMANENT_FIRESTORE_CODES.has(numeric),
      };
    }
    if (typeof raw === "string") {
      const normalized = raw.trim().toLowerCase().replace(/_/g, "-");
      const alias = FIRESTORE_CODE_ALIASES.get(normalized);
      if (alias !== undefined) {
        return {
          code: alias,
          permanent: PERMANENT_FIRESTORE_CODES.has(alias),
        };
      }
      const trimmed = raw.trim();
      return { code: trimmed || null, permanent: false };
    }
  }
  return { code: null, permanent: false };
}
