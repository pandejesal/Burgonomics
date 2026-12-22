import { Request, Response, NextFunction } from "express";
import { getApp } from "firebase-admin/app";
import { config } from "../../config/env";

/**
 * Support-ticket photo evidence — URL binding policy.
 *
 * WHAT WAS WRONG: `createTicketSchema.attachments` was
 * `z.array(z.string().url().max(500))`, so a customer could store ANY absolute
 * URL on a ticket. The partner console (`TicketEvidence.tsx`) renders those
 * URLs as <img> after a host-only allowlist, which made the console an open
 * oracle: the customer points the ticket at a URL on their OWN Firebase
 * project (a permitted host) that answers slowly or is huge, and every staff
 * member who opens the ticket fetches it. Zod's `.url()` also accepts
 * `javascript:` and `data:` — `new URL("javascript:alert(1)")` parses — so the
 * scheme was never actually restricted (verified against zod 4.6.7).
 *
 * WHAT THIS MODULE ENFORCES: an attachment is accepted only when
 *   1. it is an absolute `https:` URL (no http:, no javascript:, no data:),
 *   2. it points at a host that serves OUR bucket, and the bucket is one of
 *      ours (derived at runtime from config/env — never hardcoded), and
 *   3. the decoded object path is INSIDE the caller's own upload folder:
 *      `support-evidence/<callerUid>/<ticketRef>/<file>`.
 * That is exactly what `storage.rules` permits a client to write, so the
 * accepted set equals the set our own bucket can legitimately hold.
 *
 * The bucket is resolved at runtime because staging and production are
 * different projects. Order: explicit `FIREBASE_STORAGE_BUCKET`, then the
 * Admin SDK's configured default bucket, then the two conventional bucket
 * names for this project. Nothing is cached across a config change: the
 * resolution is memoised only once it produced a non-empty answer.
 */

/** Storage root the customer app uploads evidence under (supportService.ts). */
export const EVIDENCE_ROOT = "support-evidence";

/** Firebase Storage's download-URL host (`/v0/b/<bucket>/o/<encoded path>`). */
const FIREBASE_DOWNLOAD_HOST = "firebasestorage.googleapis.com";
/** The GCS JSON/media endpoint (`/<bucket>/<object path>`). */
const GCS_MEDIA_HOST = "storage.googleapis.com";

/** Object-depth floor: `support-evidence/<uid>/<ticketRef>/<file>` is 4. */
const MIN_EVIDENCE_SEGMENTS = 4;

/** Firebase uids are opaque, but never path separators. Fails closed otherwise. */
const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * True when `uid` is usable as a single Storage path segment. A uid containing
 * `/` or `..` would let a prefix reach outside the caller's folder (or, for the
 * erasure path, outside the user being erased), so it is refused outright.
 */
export function isSafeEvidenceUid(uid: unknown): uid is string {
  return typeof uid === "string" && UID_PATTERN.test(uid);
}

/** `support-evidence/<uid>/` — the ONLY prefix a caller may attach from. */
export function evidenceUserPrefix(uid: string): string {
  return `${EVIDENCE_ROOT}/${uid}/`;
}

let memoisedBuckets: string[] | null = null;

function conventionalBuckets(projectId: string): string[] {
  return [`${projectId}.firebasestorage.app`, `${projectId}.appspot.com`];
}

/**
 * The Admin SDK's default bucket name, or null when it cannot be determined.
 * Read lazily inside the resolver: this module is imported by
 * `core/validation.ts`, which every suite loads, and resolving a Storage client
 * at import time would pull `@google-cloud/storage` into every function's
 * cold-start graph.
 *
 * `storage().bucket()` with no name is, by the SDK's own implementation
 * (`lib/storage/storage.js`), `app.options.storageBucket` — it throws when that
 * option is unset, so the client can never name a different bucket than the
 * option already does. Reading the option is therefore equivalent without the
 * client, and a missing option resolves to null exactly as the throw did.
 */
function adminDefaultBucket(): string | null {
  try {
    const options = getApp().options;
    if (options && typeof options.storageBucket === "string" && options.storageBucket.trim()) {
      return options.storageBucket.trim();
    }
  } catch {
    // no app / not initialised — caller fails closed
  }
  return null;
}

/**
 * Every bucket id that may legitimately serve ticket evidence, most
 * authoritative first. An explicit env override WINS ALONE: if the deployment
 * says which bucket it uses, a URL into any other bucket (even a sibling name
 * for the same project) is not ours to accept.
 *
 * Returns `[]` — meaning "refuse everything" — when nothing can be resolved,
 * so a misconfigured deployment fails closed rather than accepting a foreign
 * project's URL.
 */
export function resolveEvidenceBuckets(): string[] {
  const explicit =
    typeof process.env.FIREBASE_STORAGE_BUCKET === "string"
      ? process.env.FIREBASE_STORAGE_BUCKET.trim()
      : "";
  if (explicit) return [explicit];
  if (memoisedBuckets && memoisedBuckets.length > 0) return memoisedBuckets;

  const primary = adminDefaultBucket();
  const projectId = config.firebase.projectId;
  const resolved = [
    ...(primary ? [primary] : []),
    ...(projectId ? conventionalBuckets(projectId) : []),
  ].filter((bucket, index, all) => bucket.length > 0 && all.indexOf(bucket) === index);

  if (resolved.length > 0) memoisedBuckets = resolved;
  return resolved;
}

/** The bucket the app actually writes to (the first resolved candidate). */
export function primaryEvidenceBucket(): string | null {
  return resolveEvidenceBuckets()[0] ?? null;
}

/** Test seam: forget a previously resolved bucket list. */
export function resetEvidenceBucketCache(): void {
  memoisedBuckets = null;
}

export interface ParsedEvidenceUrl {
  /** Bucket id the URL addresses (already proven to be one of ours). */
  bucket: string;
  /** Decoded object path inside that bucket. */
  objectPath: string;
}

/** True for an absolute, parseable `https:` URL (the only scheme we accept). */
export function isAbsoluteHttpsUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    // `new URL` accepts javascript:/data:/ftp: — the protocol test is the guard.
    return new URL(trimmed).protocol === "https:";
  } catch {
    return false;
  }
}

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * Parses an evidence URL into (bucket, decoded object path), or null when it
 * is not an https URL for one of OUR buckets on a host that serves them.
 *
 * `https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<encoded object>?alt=media&token=…`
 *   — what `getDownloadURL()` returns; the object path is percent-encoded, so
 *   a `%2F` separator and any encoded `..` are decoded BEFORE the prefix test.
 * `https://storage.googleapis.com/<bucket>/<object>`
 *   — the GCS media endpoint; same object, unencoded bucket segment.
 */
export function parseEvidenceUrl(
  raw: unknown,
  buckets: readonly string[] = resolveEvidenceBuckets()
): ParsedEvidenceUrl | null {
  if (typeof raw !== "string" || buckets.length === 0) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  // Explicit scheme test: `.url()` alone let javascript:/data:/ftp: through.
  if (url.protocol !== "https:") return null;

  const host = url.hostname.toLowerCase();
  let bucket: string | null = null;
  let encodedPath = "";

  if (host === FIREBASE_DOWNLOAD_HOST) {
    const match = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
    if (!match) return null;
    bucket = decode(match[1]);
    encodedPath = match[2];
  } else if (host === GCS_MEDIA_HOST) {
    const match = /^\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!match) return null;
    bucket = decode(match[1]);
    encodedPath = match[2];
  } else {
    // Any other host — including the same bucket behind a CDN — is not a
    // Storage URL we can shape-check, so it is refused.
    return null;
  }

  if (!bucket || !buckets.includes(bucket)) return null;

  const objectPath = decode(encodedPath);
  if (!objectPath) return null;

  return { bucket, objectPath };
}

/**
 * True when `raw` names a Storage URL that could address ONE OF OUR buckets.
 *
 * Erasure needs this distinction: a URL for our bucket whose object path cannot
 * be bound to the customer's folder is a REAL risk (the object may still be
 * live behind the permanent download URL in the ticket), so the caller must
 * fail closed. A URL on any other host - or a Storage URL that explicitly names
 * a different bucket - points at data this project cannot delete; dropping the
 * Firestore reference is the whole of our obligation there.
 *
 * When the host is ours but the bucket segment cannot be read, the answer is
 * `true` (fail closed): an unparseable path must never be read as "not ours".
 */
export function addressesOurStorage(
  raw: unknown,
  buckets: readonly string[] = resolveEvidenceBuckets()
): boolean {
  if (typeof raw !== "string" || buckets.length === 0) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;

  const host = url.hostname.toLowerCase();
  let bucket: string | null | undefined;
  if (host === FIREBASE_DOWNLOAD_HOST) {
    const match = /^\/v0\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
    if (!match) return true;
    bucket = decode(match[1]);
  } else if (host === GCS_MEDIA_HOST) {
    const match = /^\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!match) return true;
    bucket = decode(match[1]);
  } else {
    return false;
  }
  if (bucket === null || bucket === undefined) return true;
  return buckets.includes(bucket);
}

/**
 * True when `objectPath` is inside `uid`'s own evidence folder AND is the
 * shape the upload contract (and storage.rules) produce:
 * `support-evidence/<uid>/<ticketRef>/<file>`, no empty/dot segments, no
 * backslashes. Deeper nesting is still the caller's own folder and is accepted.
 */
export function isEvidenceObjectPathBoundToCaller(objectPath: unknown, uid: unknown): boolean {
  if (!isSafeEvidenceUid(uid)) return false;
  if (typeof objectPath !== "string" || !objectPath.startsWith(evidenceUserPrefix(uid))) return false;
  if (objectPath.includes("\\")) return false;

  const segments = objectPath.split("/");
  if (segments.length < MIN_EVIDENCE_SEGMENTS) return false;
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Indices of attachments that are not bound to `uid`'s own folder.
 *
 * Returns INDICES, never the URLs: an evidence URL carries a download token, so
 * it is a bearer credential and must not reach a log, an error body or a
 * snapshot. An empty array means everything is acceptable.
 */
export function unboundEvidenceUrlIndices(
  attachments: unknown,
  uid: unknown,
  buckets: readonly string[] = resolveEvidenceBuckets()
): number[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const offending: number[] = [];
  attachments.forEach((raw, index) => {
    const parsed = parseEvidenceUrl(raw, buckets);
    if (!parsed || !isEvidenceObjectPathBoundToCaller(parsed.objectPath, uid)) {
      offending.push(index);
    }
  });
  return offending;
}

/**
 * Express guard for `POST /tickets/create`, chained AFTER requireAuth and
 * AFTER `validateBody(createTicketSchema)` (which proves the array shape and
 * the https scheme). It answers 400 itself so a policy refusal is a client
 * error, not the route's 500 fallback — and it runs BEFORE any Firestore
 * write, so a refused ticket leaves nothing behind.
 */
export function requireCallerBoundEvidence(
  req: Request & { user?: { uid?: string } },
  res: Response,
  next: NextFunction
): void {
  const attachments = (req.body as Record<string, unknown> | undefined)?.attachments;
  const offending = unboundEvidenceUrlIndices(attachments, req.user?.uid);
  if (offending.length > 0) {
    res.status(400).json({
      error: "Invalid request body",
      // Indices only: the URLs are bearer credentials.
      details: offending.map(
        (index) =>
          `attachments.${index}: evidence URL must be an https Firebase Storage download URL under support-evidence/<your uid>/`
      ),
    });
    return;
  }
  next();
}
