import { z } from "zod";

/**
 * Shared single-segment Firestore document-id validation.
 *
 * Route inputs and service helpers frequently use a caller-supplied value as a
 * document id (`orders/{id}`, `support_tickets/{id}`, `customers/{uid}`, ...).
 * A slash path-escapes the write into a sibling/sub collection (or throws a
 * raw FirebaseError -> 500), and Firestore reserves ids matching `__.*__`.
 * One rule lives here so every boundary and service chokepoint agrees.
 */
export const MAX_FIRESTORE_DOC_ID_LENGTH = 128;
export const FIRESTORE_DOC_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const RESERVED_FIRESTORE_DOC_ID_PATTERN = /^__.*__$/;
const UNSAFE_TOKEN_CHARS = /[\s\u0000-\u001f\u007f]/;

/** True when the value is a Firestore-reserved `__.*__` document id. */
export function isReservedFirestoreDocId(value: string): boolean {
  return RESERVED_FIRESTORE_DOC_ID_PATTERN.test(value);
}

/**
 * Strict single-segment Firestore document id: 1-128 chars from
 * `[A-Za-z0-9_-]`, never `__.*__`. No trimming — callers that accept padded
 * input use the schema (which trims) or trim explicitly before checking.
 */
export function isValidFirestoreDocId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 1 || value.length > MAX_FIRESTORE_DOC_ID_LENGTH) return false;
  if (!FIRESTORE_DOC_ID_PATTERN.test(value)) return false;
  if (isReservedFirestoreDocId(value)) return false;
  return true;
}

/**
 * Device-token document ids are a single Firestore segment too, but FCM tokens
 * legitimately contain `:` and run longer than 128 chars. Reject only what
 * Firestore cannot accept as ONE safe id: slashes, `.`/`..`, `__.*__`,
 * whitespace/control characters, empty, or beyond the route's 500-char cap.
 */
export function isValidFirebaseTokenDocId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 1 || value.length > 500) return false;
  if (value === "." || value === "..") return false;
  if (value.includes("/")) return false;
  if (isReservedFirestoreDocId(value)) return false;
  if (UNSAFE_TOKEN_CHARS.test(value)) return false;
  return true;
}

/**
 * General single-segment Firestore document id used by services that accept
 * punctuation in legacy ids (e.g. ticket ids/refunds): any non-blank string up
 * to 1500 chars that Firestore can address as ONE segment - no `/`, `\`,
 * control characters, `.`/`..`, or reserved `__.*__`. This intentionally
 * allows `:`/`.` inside ids while still preventing path traversal.
 */
export const MAX_SINGLE_SEGMENT_DOC_ID_LENGTH = 1500;
const UNSAFE_SEGMENT_CHARS = /[\/\\\u0000-\u001f\u007f]/;

export function isValidSingleSegmentDocId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 1 || value.length > MAX_SINGLE_SEGMENT_DOC_ID_LENGTH) return false;
  if (value.trim().length === 0) return false;
  if (value === "." || value === "..") return false;
  if (isReservedFirestoreDocId(value)) return false;
  return !UNSAFE_SEGMENT_CHARS.test(value);
}

export function makeSingleSegmentDocIdSchema(options?: {
  min?: number;
  max?: number;
  trim?: boolean;
}): z.ZodString {
  const min = options?.min ?? 1;
  const max = options?.max ?? MAX_SINGLE_SEGMENT_DOC_ID_LENGTH;
  const base = options?.trim === false ? z.string() : z.string().trim();
  return base
    .min(min, `must be at least ${min} character${min === 1 ? "" : "s"}`)
    .max(max, `must be at most ${max} characters`)
    .refine(
      (value) =>
        value !== "." &&
        value !== ".." &&
        !isReservedFirestoreDocId(value) &&
        value.trim().length > 0 &&
        !UNSAFE_SEGMENT_CHARS.test(value),
      "must be a single document id"
    );
}

/**
 * Strict Firestore doc-id schema (default 1-128 chars). `min`/`max` are
 * available for fields with a tighter domain bound (e.g. coupon codes are
 * 2-64); the charset and reserved-id rules stay identical. `trim` defaults to
 * true for form-like fields, but routes whose contract deliberately rejects
 * padded ids (delivery OTP orderId) pass `trim: false`.
 */
export function makeFirestoreDocIdSchema(options?: {
  min?: number;
  max?: number;
  trim?: boolean;
}): z.ZodString {
  const min = options?.min ?? 1;
  const max = options?.max ?? MAX_FIRESTORE_DOC_ID_LENGTH;
  const base = options?.trim === false ? z.string() : z.string().trim();
  return base
    .min(min, `must be at least ${min} character${min === 1 ? "" : "s"}`)
    .max(max, `must be at most ${max} characters`)
    .regex(FIRESTORE_DOC_ID_PATTERN, "must be a single document id")
    .refine((value) => !isReservedFirestoreDocId(value), "is a reserved document id");
}

export const firestoreDocIdSchema = makeFirestoreDocIdSchema();

/**
 * Single-segment device-token schema (FCM tokens are single doc ids but may
 * contain `:` and exceed 128 chars; the shared token cap is 500).
 */
export function makeFirebaseTokenDocIdSchema(options?: {
  min?: number;
  max?: number;
}): z.ZodString {
  const min = options?.min ?? 1;
  const max = options?.max ?? 500;
  return z
    .string()
    .trim()
    .min(min, "is required")
    .max(max, `must be at most ${max} characters`)
    .refine(isValidFirebaseTokenDocId, "must be a single safe device-token document id");
}

export const firebaseTokenDocIdSchema = makeFirebaseTokenDocIdSchema();
