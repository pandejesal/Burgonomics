import {
  isConsentPurpose,
  type ConsentPurpose,
} from "./consent";

/**
 * Consent-state READ GATE (W7-R5-F1).
 *
 * `users/{uid}/consent_state/{purpose}` was write-only evidence: the customer's
 * banner/settings decision was recorded durably, but every sender gated on
 * something else (WhatsApp on `order.whatsappOptIn`, promotional pushes on
 * `device_prefs` defaults). A customer who explicitly WITHDREW a purpose could
 * therefore still receive exactly that processing.
 *
 * This module is the one bounded reader those senders use. Rules, deliberately
 * narrow:
 *
 *   1. ONLY an explicit recorded `granted: false` BLOCKS. That is the whole
 *      point: the withdrawal is evidence the server must honour.
 *   2. An ABSENT row does not block (`absent`). Product intent is fail-open by
 *      absence: the optional purposes existed before this collection did, and
 *      the customer's other gates (`order.whatsappOptIn`, `device_prefs`) still
 *      decide. Treating absence as a refusal would silently stop every send
 *      for every legacy account.
 *   3. An UNREADABLE row is NOT permission: for PROMOTIONAL sends
 *      (offers/announcements/marketing) an unreadable decision must fail
 *      CLOSED (`blocksPromotionalSend`), because consent to market cannot be
 *      invented from a failed read. Transactional purposes keep availability
 *      behaviour (`blocksSend`): a datastore blip must not become an order-
 *      update outage, and the unreadable decision is still reported in the
 *      caller's counters so "no decision" and "could not read" stay visible.
 *   4. A row is only evidence when it names the SAME purpose and carries a
 *      boolean decision. A malformed / cross-purpose row is `absent` (never a
 *      forged `false` from another purpose's doc, and never a forged `true`).
 *
 * Reads are bounded: one direct document read per uid/purpose, or one
 * `getAll` chunk (500 refs) per wave when the SDK exposes it.
 */

export type ConsentDecision = "granted" | "withdrawn" | "absent" | "unreadable";

/** Consent purpose that governs WhatsApp order updates. */
export const WHATSAPP_CONSENT_PURPOSE: ConsentPurpose = "whatsapp_updates";
/** Consent purpose that governs promotional offers/announcements. */
export const MARKETING_CONSENT_PURPOSE: ConsentPurpose = "marketing";

export interface ConsentGateOptions {
  /** Firestore client or fake. Defaults to the lazy Admin SDK client. */
  db?: unknown;
}

interface ConsentDocSnapshot {
  exists?: boolean;
  data?: () => Record<string, unknown> | undefined;
}

interface ConsentDocRef {
  get?: () => Promise<ConsentDocSnapshot>;
}

interface ConsentCollectionRef {
  doc(id: string): ConsentDocRef;
}

interface ConsentUserRef {
  collection(name: string): ConsentCollectionRef;
}

interface ConsentGateDb {
  collection(name: string): { doc(id: string): ConsentUserRef };
  getAll?: (...refs: unknown[]) => Promise<ConsentDocSnapshot[]>;
}

/** `getAll` chunk size: the Admin SDK caps a batch at 500 document reads. */
const CONSENT_READ_CHUNK = 500;

function asGateDb(value: unknown): ConsentGateDb | null {
  const db = value as ConsentGateDb | null | undefined;
  return db && typeof db.collection === "function" ? db : null;
}

function consentDocRef(
  db: ConsentGateDb,
  uid: string,
  purpose: ConsentPurpose
): ConsentDocRef | null {
  try {
    const users = db.collection("users");
    if (!users || typeof users.doc !== "function") return null;
    const user = users.doc(uid);
    if (!user || typeof user.collection !== "function") return null;
    const state = user.collection("consent_state");
    if (!state || typeof state.doc !== "function") return null;
    return state.doc(purpose);
  } catch {
    return null;
  }
}

/** Projects one stored document into a decision for `purpose`. */
export function decisionFromConsentDoc(
  purpose: ConsentPurpose,
  snap: ConsentDocSnapshot | null | undefined
): ConsentDecision {
  if (!snap || snap.exists !== true || typeof snap.data !== "function") {
    return "absent";
  }
  let data: Record<string, unknown> | undefined;
  try {
    data = snap.data();
  } catch {
    return "unreadable";
  }
  if (!data) return "absent";
  // The doc id already names the purpose, but a row is only evidence when the
  // document AGREES: this is what stops a stray marketing doc answer from
  // being read as a WhatsApp decision (and vice versa).
  if (!isConsentPurpose(data.purpose) || data.purpose !== purpose) {
    return "absent";
  }
  if (typeof data.granted !== "boolean") return "absent";
  return data.granted ? "granted" : "withdrawn";
}

/** True only for the one decision that must block a transactional send. */
export function blocksSend(decision: ConsentDecision): boolean {
  return decision === "withdrawn";
}

/**
 * Promotional sends (offers / announcements / marketing) fail CLOSED: an
 * explicit withdrawal OR an unreadable consent row blocks the send. A failed
 * read cannot prove consent, and marketing without provable consent must not
 * proceed. Absent still means "no recorded decision" (order/profile gates and
 * documented defaults still decide).
 */
export function blocksPromotionalSend(decision: ConsentDecision): boolean {
  return blocksSend(decision) || decision === "unreadable";
}

/**
 * Reads ONE purpose decision for ONE account. Never throws: any failure is
 * reported as `unreadable` (see rule 3 above).
 */
export async function readConsentDecision(
  uid: unknown,
  purpose: ConsentPurpose,
  options: ConsentGateOptions = {}
): Promise<ConsentDecision> {
  if (typeof uid !== "string" || !uid.trim() || !isConsentPurpose(purpose)) {
    return "absent";
  }
  let firestore: ConsentGateDb | null;
  try {
    firestore = asGateDb(options.db ?? (await import("../../core/firebase")).db);
  } catch {
    return "unreadable";
  }
  if (!firestore) return "unreadable";

  const ref = consentDocRef(firestore, uid, purpose);
  if (!ref) return "unreadable";

  try {
    if (typeof ref.get !== "function") return "unreadable";
    const snap = await ref.get();
    return decisionFromConsentDoc(purpose, snap);
  } catch {
    return "unreadable";
  }
}

export interface ConsentDecisionSnapshot {
  /** uid -> decision. Every requested uid is present. */
  decisions: Map<string, ConsentDecision>;
  /** Accounts whose row could not be read at all (reported, never blocking). */
  unreadable: string[];
}

/**
 * Batch variant for a broadcast wave. Uses `getAll` when the client exposes it
 * (one chunked round-trip for the wave), otherwise one direct read per uid.
 * Duplicate uids are read once.
 */
export async function loadConsentDecisions(
  uids: ReadonlyArray<string | null | undefined>,
  purpose: ConsentPurpose,
  options: ConsentGateOptions = {}
): Promise<ConsentDecisionSnapshot> {
  const decisions = new Map<string, ConsentDecision>();
  const unreadable: string[] = [];
  const wanted: string[] = [];
  const seen = new Set<string>();
  for (const uid of uids) {
    if (typeof uid !== "string" || !uid.trim() || seen.has(uid)) continue;
    seen.add(uid);
    wanted.push(uid);
  }
  if (wanted.length === 0 || !isConsentPurpose(purpose)) {
    return { decisions, unreadable };
  }

  let firestore: ConsentGateDb | null;
  try {
    firestore = asGateDb(options.db ?? (await import("../../core/firebase")).db);
  } catch {
    firestore = null;
  }
  if (!firestore) {
    for (const uid of wanted) {
      decisions.set(uid, "unreadable");
      unreadable.push(uid);
    }
    return { decisions, unreadable };
  }

  const ordered: Array<{ uid: string; ref: ConsentDocRef }> = [];
  for (const uid of wanted) {
    const ref = consentDocRef(firestore, uid, purpose);
    if (!ref) {
      decisions.set(uid, "unreadable");
      unreadable.push(uid);
      continue;
    }
    ordered.push({ uid, ref });
  }

  const canGetAll = typeof firestore.getAll === "function";
  for (let i = 0; i < ordered.length; i += CONSENT_READ_CHUNK) {
    const chunk = ordered.slice(i, i + CONSENT_READ_CHUNK);
    if (canGetAll) {
      try {
        const snaps = await firestore.getAll!(...chunk.map((entry) => entry.ref));
        chunk.forEach((entry, index) => {
          decisions.set(
            entry.uid,
            decisionFromConsentDoc(purpose, snaps?.[index])
          );
        });
        continue;
      } catch {
        // Fall through to the direct reads below; the chunk is not yet decided.
      }
    }
    for (const entry of chunk) {
      try {
        if (typeof entry.ref.get !== "function") {
          decisions.set(entry.uid, "unreadable");
          unreadable.push(entry.uid);
          continue;
        }
        const snap = await entry.ref.get();
        decisions.set(entry.uid, decisionFromConsentDoc(purpose, snap));
      } catch {
        decisions.set(entry.uid, "unreadable");
        unreadable.push(entry.uid);
      }
    }
  }

  for (const [uid, decision] of decisions) {
    if (decision === "unreadable" && !unreadable.includes(uid)) unreadable.push(uid);
  }

  return { decisions, unreadable };
}
