/**
 * DPDP consent records.
 *
 * The customer app's banner and settings toggles are the UI. This module is
 * the durable evidence: every grant or withdrawal appends a row to
 * `users/{uid}/consent_events` and merges the current state into
 * `users/{uid}/consent_state/{purpose}`.
 *
 * Both live UNDER the user document on purpose. The account-deletion trigger
 * already recursively deletes that subtree, so an erasure request removes the
 * consent history with the rest of the account instead of leaving an orphaned
 * top-level collection behind.
 *
 * Server-only: Firestore rules deny client writes to both subcollections. A
 * customer can therefore never backdate, forge or silently delete a consent
 * event by writing directly from the browser.
 */

/** Bump this whenever the notice text or purpose list changes. */
export const CONSENT_NOTICE_VERSION = "2026-12-14";

/**
 * Notice versions the server will ACCEPT as evidence (W7-R5-F3).
 *
 * `noticeVersion` used to be client-asserted free text bounded only by length,
 * so a caller could stamp an arbitrary future/imagined notice (or a 64-char
 * blob) onto a consent event: the durable evidence then named a notice that was
 * never shown. The allowlist is the current version, plus any HISTORICAL
 * version whose text was actually shipped while consent rows were being
 * recorded — a customer who accepted an older notice keeps that evidence.
 *
 * Currently no historical version has ever been shipped: `2026-12-14` is the
 * first and only notice, so the list holds exactly one entry. When the notice
 * text changes, ADD the previous value here and bump
 * `CONSENT_NOTICE_VERSION`; never remove an entry, or a later replay of real
 * evidence would be refused.
 */
export const SUPPORTED_NOTICE_VERSIONS: readonly string[] = Object.freeze([
  CONSENT_NOTICE_VERSION,
]);

/** True only for a notice version this server is known to have published. */
export function isSupportedNoticeVersion(value: unknown): value is string {
  return typeof value === "string" && SUPPORTED_NOTICE_VERSIONS.includes(value);
}

/**
 * Purpose list. `essential` covers account, order, payment, delivery, support
 * and security processing: it rests on the CONTRACT with the customer (and on
 * legal obligation for payment/tax records), not on consent, so it is granted by
 * using the service and can never be withdrawn while an account is open. The
 * other four are optional, default OFF, and freely withdrawable.
 */
export const CONSENT_PURPOSES = [
  "essential",
  "analytics",
  "personalized_ads",
  "whatsapp_updates",
  "marketing",
] as const;

export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export function isConsentPurpose(value: unknown): value is ConsentPurpose {
  return (
    typeof value === "string" &&
    (CONSENT_PURPOSES as readonly string[]).includes(value)
  );
}

export interface ConsentStateRow {
  purpose: ConsentPurpose;
  granted: boolean;
  noticeVersion: string;
  method: string | null;
  /**
   * Evidence timestamp. `null` only for a legacy/malformed row that was
   * REPAIRED on read and carried no usable instant — the projection reports
   * that in `projection.repaired` instead of inventing a timestamp.
   */
  updatedAt: string | null;
}

/**
 * How the stored `consent_state` docs were projected into the response
 * (W7-R5-F5). Before this, a malformed row was dropped silently and a legacy
 * `essential: false` row was returned verbatim even though the server never
 * honours it. Both are now reported instead of hidden.
 */
export interface ConsentProjection {
  /** Rows whose missing/malformed noticeVersion or updatedAt was repaired. */
  repaired: number;
  /** Rows dropped because their purpose or decision was unusable. */
  skipped: number;
  /** Rows whose stored `essential:false` was projected to `granted:true`. */
  essentialCoerced: number;
}

export interface ConsentState {
  uid: string;
  noticeVersion: string;
  purposes: ConsentStateRow[];
  /** Additive diagnostics; never changes the shape of `purposes`. */
  projection: ConsentProjection;
}

export interface RecordConsentInput {
  uid: string;
  purpose: ConsentPurpose;
  granted: boolean;
  noticeVersion?: string;
  method?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  nowMs?: number;
}

export class ConsentError extends Error {
  constructor(
    message: string,
    readonly statusCode: number = 400,
    readonly code: string = "INVALID_CONSENT"
  ) {
    super(message);
    this.name = "ConsentError";
  }
}

/** Minimal Firestore surface consumed here (the Admin SDK satisfies it). */
interface ConsentDocRef {
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
}

interface ConsentCollectionRef {
  doc(id: string): ConsentDocRef & { collection(name: string): ConsentCollectionRef };
  add(data: Record<string, unknown>): Promise<unknown>;
  get(): Promise<{
    docs?: Array<{ id: string; data(): Record<string, unknown> | undefined }>;
  }>;
}

interface ConsentWriteBatch {
  set(
    ref: ConsentDocRef,
    data: Record<string, unknown>,
    options?: { merge?: boolean }
  ): unknown;
  commit(): Promise<unknown>;
}

interface ConsentDb {
  collection(name: string): ConsentCollectionRef;
  batch?(): ConsentWriteBatch;
}

export interface ConsentWorkerOptions {
  /** Firestore client or fake. Defaults to the lazy Admin SDK client. */
  db?: unknown;
}

function asConsentDb(value: unknown): ConsentDb {
  const db = value as ConsentDb | null | undefined;
  if (!db || typeof db.collection !== "function") {
    throw new ConsentError("Firestore unavailable", 503, "CONSENT_UNAVAILABLE");
  }
  return db;
}

function isStateRow(value: Record<string, unknown> | undefined): value is Record<string, unknown> {
  return (
    !!value &&
    isConsentPurpose(value.purpose) &&
    typeof value.granted === "boolean"
  );
}

/**
 * Project one stored row (W7-R5-F5).
 *
 * - `essential` can never be withdrawn, so a legacy row that says
 *   `essential:false` is projected back to `granted:true` while KEEPING its
 *   original `updatedAt`/`method`/`noticeVersion` evidence (`essentialCoerced`).
 *   `recordConsent` already refuses such a write (W6-R5-F5); this repays rows
 *   written before that guard.
 * - A row with a usable purpose + boolean decision but a missing/malformed
 *   `noticeVersion` or `updatedAt` is REPAIRED (current notice version, null
 *   instant) and counted, instead of vanishing (`repaired`).
 * - A row whose purpose/decision is unusable is counted as `skipped` rather
 *   than silently dropped.
 */
function projectStateRow(
  raw: Record<string, unknown>,
  projection: ConsentProjection
): ConsentStateRow | null {
  if (!isStateRow(raw)) {
    projection.skipped += 1;
    return null;
  }
  const purpose = raw.purpose as ConsentPurpose;
  let repaired = false;

  let noticeVersion =
    typeof raw.noticeVersion === "string" ? raw.noticeVersion.trim() : "";
  if (!noticeVersion || noticeVersion.length > 64) {
    noticeVersion = CONSENT_NOTICE_VERSION;
    repaired = true;
  }

  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.trim()
      ? raw.updatedAt
      : null;
  if (updatedAt === null) repaired = true;

  let granted = raw.granted as boolean;
  if (purpose === "essential" && granted === false) {
    // Contractual processing is never off while the account is open.
    granted = true;
    projection.essentialCoerced += 1;
  }

  if (repaired) projection.repaired += 1;

  return {
    purpose,
    granted,
    noticeVersion,
    method: typeof raw.method === "string" ? raw.method : null,
    updatedAt,
  };
}

/**
 * Records one consent decision. Returns the current state row for the purpose.
 *
 * State and evidence are committed in one atomic batch (W5-R5-F2), so a failed
 * write can never leave an effective state row without its append-only event.
 * The event id is deterministic (purpose + instant + decision), which makes a
 * retry idempotent while a later decision - even in the same millisecond -
 * still appends a distinct row and never overwrites earlier evidence.
 *
 * W6-R5-F5: WITHDRAWING `essential` is refused (409
 * ESSENTIAL_NOT_WITHDRAWABLE). Order fulfilment, payment records, delivery and
 * support are contractual processing that continues regardless of a toggle, so
 * recording "essential: false" would manufacture evidence of a state the server
 * does not honour. Granting it (the banner, or the settings echo) still records
 * normally, and the four optional purposes remain fully withdrawable.
 */
export async function recordConsent(
  input: RecordConsentInput,
  options: ConsentWorkerOptions = {}
): Promise<ConsentStateRow> {
  if (!input || typeof input.uid !== "string" || !input.uid.trim()) {
    throw new ConsentError("A signed-in account is required.", 401, "UNAUTHORIZED");
  }
  if (!isConsentPurpose(input.purpose)) {
    throw new ConsentError("Unknown consent purpose.", 400, "INVALID_PURPOSE");
  }
  if (typeof input.granted !== "boolean") {
    throw new ConsentError("Consent must be an explicit true or false.", 400, "INVALID_DECISION");
  }
  if (input.purpose === "essential" && input.granted === false) {
    throw new ConsentError(
      "Essential processing cannot be withdrawn: account, order, payment, delivery and support records are required to run your account. To stop using the service, close your account instead.",
      409,
      "ESSENTIAL_NOT_WITHDRAWABLE"
    );
  }

  const nowMs = Number.isFinite(input.nowMs) ? (input.nowMs as number) : Date.now();
  const noticeVersion = input.noticeVersion?.trim() || CONSENT_NOTICE_VERSION;
  if (noticeVersion.length > 64) {
    throw new ConsentError("Notice version is too long.", 400, "INVALID_NOTICE_VERSION");
  }
  // W7-R5-F3: the version names the notice the customer was SHOWN. Only a
  // version this server actually published is evidence; anything else (a
  // future date, a client-invented tag) is refused before any write.
  if (!isSupportedNoticeVersion(noticeVersion)) {
    throw new ConsentError(
      "Unknown consent notice version.",
      400,
      "INVALID_NOTICE_VERSION"
    );
  }
  const method = input.method?.trim() || "api";
  if (method.length > 64) {
    throw new ConsentError("Consent method is too long.", 400, "INVALID_METHOD");
  }

  const row: ConsentStateRow = {
    purpose: input.purpose,
    granted: input.granted,
    noticeVersion,
    method,
    updatedAt: new Date(nowMs).toISOString(),
  };

  const firestore = asConsentDb(
    options.db ?? (await import("../../core/firebase")).db
  );
  const userRef = firestore.collection("users").doc(input.uid);
  const stateRef = userRef.collection("consent_state").doc(input.purpose);
  const eventRef = userRef
    .collection("consent_events")
    .doc(
      `consent_${input.purpose}_${nowMs}_${row.granted ? "grant" : "withdraw"}`
    );

  if (typeof firestore.batch !== "function") {
    throw new ConsentError(
      "Consent storage unavailable.",
      503,
      "CONSENT_UNAVAILABLE"
    );
  }

  const eventRow = {
    ...row,
    at: new Date(nowMs),
    actor: "customer",
  };
  try {
    const batch = firestore.batch();
    batch.set(stateRef, { ...row }, { merge: true });
    batch.set(eventRef, eventRow);
    await batch.commit();
  } catch (error) {
    if (error instanceof ConsentError) throw error;
    throw new ConsentError(
      "Failed to record consent.",
      503,
      "CONSENT_RECORD_FAILED"
    );
  }

  return row;
}

/**
 * Reads the current consent state for one account. Missing purposes are simply
 * absent; the caller must treat an absent optional purpose as OFF.
 *
 * Projection (W7-R5-F5): the response is the EFFECTIVE state, not a raw dump.
 * `essential` is always granted, malformed-but-usable rows are repaired, and
 * unusable rows are counted — never silently dropped. Counts live in
 * `projection` so a caller can see that the datastore held rows the state could
 * not express.
 *
 * A datastore read FAILURE is a 503 `CONSENT_READ_FAILED` with a fixed message
 * (W7-R5-F4): it used to escape as a raw 500, while the write path already
 * answered 503 for the same class of fault. No driver detail is carried.
 */
export async function readConsentState(
  uid: string,
  options: ConsentWorkerOptions = {}
): Promise<ConsentState> {
  if (typeof uid !== "string" || !uid.trim()) {
    throw new ConsentError("A signed-in account is required.", 401, "UNAUTHORIZED");
  }
  const firestore = asConsentDb(
    options.db ?? (await import("../../core/firebase")).db
  );

  let snap: {
    docs?: Array<{ id: string; data(): Record<string, unknown> | undefined }>;
  };
  try {
    snap = await firestore
      .collection("users")
      .doc(uid)
      .collection("consent_state")
      .get();
  } catch {
    // Fixed body: the driver message can echo document paths/ids.
    throw new ConsentError(
      "Failed to read consent state",
      503,
      "CONSENT_READ_FAILED"
    );
  }

  const projection: ConsentProjection = {
    repaired: 0,
    skipped: 0,
    essentialCoerced: 0,
  };
  const seen = new Set<ConsentPurpose>();
  const rows: ConsentStateRow[] = [];
  for (const doc of snap.docs ?? []) {
    const data = doc.data();
    if (!data) {
      projection.skipped += 1;
      continue;
    }
    const projected = projectStateRow(data, projection);
    if (!projected) continue;
    if (seen.has(projected.purpose)) {
      // Two documents claiming one purpose: the response is a STATE, so one
      // row per purpose. The duplicate is reported, not hidden.
      projection.skipped += 1;
      continue;
    }
    seen.add(projected.purpose);
    rows.push(projected);
  }
  rows.sort(
    (a, b) =>
      CONSENT_PURPOSES.indexOf(a.purpose) - CONSENT_PURPOSES.indexOf(b.purpose)
  );

  return {
    uid,
    noticeVersion: CONSENT_NOTICE_VERSION,
    purposes: rows,
    projection,
  };
}
