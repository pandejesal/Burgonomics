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
  updatedAt: string;
}

export interface ConsentState {
  uid: string;
  noticeVersion: string;
  purposes: ConsentStateRow[];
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
    typeof value.granted === "boolean" &&
    typeof value.noticeVersion === "string" &&
    typeof value.updatedAt === "string"
  );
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
  const snap = await firestore
    .collection("users")
    .doc(uid)
    .collection("consent_state")
    .get();

  const rows = (snap.docs ?? [])
    .map((doc) => doc.data())
    .filter(isStateRow)
    .map((data) => ({
      purpose: data.purpose as ConsentPurpose,
      granted: data.granted as boolean,
      noticeVersion: data.noticeVersion as string,
      method: typeof data.method === "string" ? data.method : null,
      updatedAt: data.updatedAt as string,
    }))
    .sort(
      (a, b) =>
        CONSENT_PURPOSES.indexOf(a.purpose) - CONSENT_PURPOSES.indexOf(b.purpose)
    );

  return {
    uid,
    noticeVersion: CONSENT_NOTICE_VERSION,
    purposes: rows,
  };
}
