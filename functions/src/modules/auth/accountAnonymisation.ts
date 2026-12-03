import * as admin from "firebase-admin";
import { db } from "../../core/firebase";
import { writeAuditLog } from "../audit/auditLog";
import { deleteEvidenceForUser } from "./evidenceStorage";

/**
 * SEC-11 (A3 finding 3, owner decision 2026-11-25 #2): deleting an account
 * must ANONYMISE the personal details on everything we keep.
 *
 * The deletion flow already erases `users/{uid}`, `customers/{uid}`, the cart
 * and the device tokens. What it never touched was the retained business
 * record: every past order kept the customer's name, phone and delivery
 * address, and those documents stay readable to support, brand admins and the
 * branch. Keeping the MONEY is a legitimate tax obligation; keeping the person
 * is not.
 *
 * What is REMOVED (personal data):
 *   - orders: customerName / customerPhone / customerEmail, the address and
 *     deliveryAddress maps (and the contact fields dispatch copies out of
 *     them), free-text order notes, per-line notes, and any PII an older
 *     `cashReceipt` snapshot may carry.
 *   - delivery_fee_quotes: the drop coordinates and the owning uid.
 *   - support_tickets: customerName / customerPhone, the customer's name and
 *     uid on every timeline event they authored, every customer-authored
 *     FREE TEXT (subject, description, message) - replaced with
 *     REDACTED_TEXT - and the `attachments` list. The PHOTOGRAPHS those
 *     attachments pointed at are deleted from Cloud Storage under
 *     `support-evidence/{uid}/` (evidenceStorage.ts); a download-token URL is a
 *     permanent public bearer credential, so leaving the object behind would
 *     leave the person's photo fetchable forever. Staff events keep their words
 *     untouched.
 *   - chats/*: participantNames[uid], the DM title and lastMessageSender, every
 *     message's senderName, every customer-authored message body, and the
 *     thread's lastMessageText when that preview was the customer's own.
 *   - support_feedback: the customer-authored `comment`.
 *
 * The customer's uid is kept on `support_tickets.customerId` (and
 * `orders.customerId`, quotes, ledger): it is an opaque account reference that
 * the client contract, the retention/audit trail and the deletion receipt all
 * key on, and it identifies nobody once the Auth user and profile are gone. No
 * NAME, phone, address, email or free text survives.
 *
 * What is KEPT (tax / accounting): ids, branch, store, order type, items and
 * their prices, every totals/pricing map, cash due, payment status, POS state,
 * settlement stamps, and all timestamps.
 *
 * The scrub is IDEMPOTENT (a document that already carries
 * `piiAnonymisedAt` is skipped, and every patch writes the same final values)
 * and AUDITED (one `admin_audit_logs` row plus a per-uid ledger document with
 * the counts that were changed).
 */

export const ANONYMISATION_LEDGER = "account_pii_anonymisation";

/** Non-PII placeholder written where a human name used to be. */
export const ANONYMISED_NAME = "Deleted User";

/**
 * F8 (session 20261129): placeholder for customer-authored FREE TEXT on a
 * retained record. Free text is where names, phones and addresses actually
 * live (a ticket body, a chat line, a feedback comment), so it is replaced
 * rather than parsed. Staff-authored text is never touched.
 */
export const REDACTED_TEXT = "[redacted: account deleted]";

/** Address map placeholder: the shape stays a map, the person is gone. */
const ANONYMISED_ADDRESS = { anonymised: true } as const;

/** Order fields that are personal data by name and are deleted outright. */
export const ORDER_PII_FIELDS = [
  "customerName",
  "customerPhone",
  "customerEmail",
  "customerPhoneSource",
  "customerPhoneResolvedAt",
  "deliveryContact",
  "deliveryContactName",
  "deliveryContactPhone",
  "recipient",
  "recipientName",
  "recipientPhone",
  "deliveryInstructions",
  "fulfillmentInstructions",
  "notes",
  "customerNote",
  "specialInstructions",
] as const;

/** Nested contact keys that may appear inside address-like maps. */
export const CONTACT_MAP_KEYS = [
  "contactName",
  "contactPhone",
  "contactEmail",
  "name",
  "phone",
  "email",
  "mobile",
] as const;

export interface AnonymisationCounts {
  orders: number;
  quotes: number;
  tickets: number;
  chats: number;
  messages: number;
  /** support_feedback rows whose customer-authored comment was redacted. */
  feedback: number;
  /** Storage objects deleted from `support-evidence/{uid}/` (evidence photos). */
  evidenceFiles: number;
  /**
   * True when Storage CONFIRMED the evidence prefix was erased (0 files is a
   * success: nothing was uploaded). False means erasure is NOT proven complete.
   */
  evidenceErased: boolean;
  /** Retryable failure reason when the evidence deletion could not be proven. */
  evidenceFailure: string | null;
  skipped: number;
  failed: number;
  remaining: number;
}

const ZERO: AnonymisationCounts = {
  orders: 0,
  quotes: 0,
  tickets: 0,
  chats: 0,
  messages: 0,
  feedback: 0,
  evidenceFiles: 0,
  evidenceErased: false,
  evidenceFailure: null,
  skipped: 0,
  failed: 0,
  remaining: 0,
};

const DELETED = () => admin.firestore.FieldValue.delete();

function isPlainObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** True when a map still carries any contact key with a non-empty value. */
function mapHasContact(map: any): boolean {
  if (!isPlainObject(map)) return false;
  return CONTACT_MAP_KEYS.some((key) => {
    const value = map[key];
    return typeof value === "string" ? value.trim().length > 0 : value != null;
  });
}

/** Line items keep their name/price; only the free-text note is personal. */
function scrubLineNotes(items: unknown): { changed: boolean; items: unknown } {
  if (!Array.isArray(items)) return { changed: false, items };
  let changed = false;
  const next = items.map((item) => {
    if (!isPlainObject(item)) return item;
    const keys = Object.keys(item).filter((k) => k === "notes" || k === "note" || k === "specialInstructions");
    if (keys.length === 0) return item;
    changed = true;
    const copy: Record<string, any> = { ...item };
    for (const key of keys) delete copy[key];
    return copy;
  });
  return { changed, items: next };
}
/**
 * The merge patch that anonymises ONE order.
 *
 * Returns `{}` when the document is already anonymised, so callers can treat
 * an empty patch as "nothing to do" and the whole job is re-runnable.
 */
export function orderAnonymisationPatch(order: any): Record<string, any> {
  if (!isPlainObject(order)) return {};
  if (order.piiAnonymisedAt != null) return {};

  const patch: Record<string, any> = {};

  for (const field of ORDER_PII_FIELDS) {
    if (field in order) patch[field] = DELETED();
  }

  for (const field of ["address", "deliveryAddress", "dropAddress", "customerAddress"] as const) {
    if (field in order) patch[field] = { ...ANONYMISED_ADDRESS };
  }

  // A `customer` snapshot map (older paid orders) keeps only nothing personal.
  if (isPlainObject(order.customer)) {
    patch.customer = { anonymised: true };
  }

  // `items` and `customerLines` are two DIFFERENT retained copies (a legacy
  // reader may see either), so each is scrubbed on its own. Scrubbing one and
  // writing the result into both would replace the other copy's lines with this
  // one's — silently rewriting the order's contents.
  for (const field of ["items", "customerLines"] as const) {
    const scrubbed = scrubLineNotes(order[field]);
    if (scrubbed.changed) patch[field] = scrubbed.items;
  }

  // The receipt is amounts only in the current writer, but an older snapshot
  // must not smuggle a name/phone/address through the tax record. The map is
  // REWRITTEN without those keys rather than patched with nested delete
  // sentinels, so the stored shape never depends on a nested-delete rule.
  if (isPlainObject(order.cashReceipt)) {
    const receipt = { ...order.cashReceipt };
    for (const field of ["customerName", "customerPhone", "customerEmail", "address", "deliveryAddress"] as const) {
      delete (receipt as any)[field];
    }
    patch.cashReceipt = receipt;
  }

  // Consent is personal: a deleted account cannot be opted in.
  if (order.whatsappOptIn === true || "whatsappOptInAt" in order) {
    patch.whatsappOptIn = false;
    if ("whatsappOptInAt" in order) patch.whatsappOptInAt = DELETED();
  }

  patch.piiAnonymisedAt = admin.firestore.FieldValue.serverTimestamp();
  patch.updatedAt = admin.firestore.FieldValue.serverTimestamp();
  return patch;
}

/** True when a timeline event belongs to the deleted account. */
function isDeletedActor(event: any, uid: string): boolean {
  if (!isPlainObject(event)) return false;
  if (uid && typeof event.actorId === "string" && event.actorId === uid) return true;
  // Legacy events carry only the role. The customer is the ONLY party a
  // deletion applies to; a staff/system name is never ours to rewrite.
  return event.actorRole === "customer";
}

/**
 * The ticket's conversation history is part of the retained case, but every
 * event the CUSTOMER authored repeats their display name in `actorName`. The
 * first pass only deleted the top-level fields, so a deleted user's name kept
 * living in `timeline[].actorName` (and was still readable to support, brand
 * and branch staff). Each customer event is rewritten to the placeholder and
 * its uid reference is dropped; staff and system events are untouched.
 */
export function scrubTicketTimeline(timeline: unknown, uid: string): { changed: boolean; timeline: unknown } {
  if (!Array.isArray(timeline)) return { changed: false, timeline };
  let changed = false;
  const next = timeline.map((event) => {
    if (!isDeletedActor(event, uid)) return event;
    const copy: Record<string, any> = { ...event };
    if (copy.actorName !== ANONYMISED_NAME) {
      copy.actorName = ANONYMISED_NAME;
      changed = true;
    }
    // F8: the event's own text is customer-authored free text ("Ticket raised:
    // <subject>", a reply body). The case keeps the EVENT; the words go.
    if (typeof copy.message === "string" && copy.message.length > 0) {
      copy.message = REDACTED_TEXT;
      changed = true;
    }
    // The raw uid is a personal identifier too: a reader must not be able to
    // re-link the case to the deleted account through the timeline.
    if ("actorId" in copy) {
      delete copy.actorId;
      changed = true;
    }
    return copy;
  });
  return { changed, timeline: next };
}

/** Same contract for a support ticket: who is gone, the case stays. */
export function ticketAnonymisationPatch(ticket: any, uid = ""): Record<string, any> {
  if (!isPlainObject(ticket)) return {};
  const patch: Record<string, any> = {};

  // EVIDENCE URLs ARE BEARER CREDENTIALS. A Firebase download URL grants
  // permanent public read of the object to anyone holding it, so a ticket that
  // still lists the deleted customer's photos keeps pointing at their data (and
  // the photos are deleted from Storage by the time this patch is written, so
  // every surviving URL is a dead link). Cleared BEFORE the `piiAnonymisedAt`
  // idempotence check on purpose: tickets anonymised by an earlier version of
  // this module are already marked while still carrying their attachments, and
  // a re-run must finish that erasure. A second run finds no attachments and
  // yields no patch, so the job still settles.
  if (Array.isArray(ticket.attachments) && ticket.attachments.length > 0) {
    patch.attachments = DELETED();
  }

  if (ticket.piiAnonymisedAt != null) return patch;
  if ("customerName" in ticket) patch.customerName = ANONYMISED_NAME;
  for (const field of ["customerPhone", "customerEmail"] as const) {
    if (field in ticket) patch[field] = DELETED();
  }
  // F8: subject and description are typed by the customer and routinely carry a
  // name, a phone number and an address. The case keeps its id, category,
  // priority, status and staff replies; the evidence attachments are dropped
  // above (their objects are deleted from Storage) because a download URL is a
  // bearer credential for the deleted person's photograph.
  for (const field of ["subject", "description"] as const) {
    if (typeof ticket[field] === "string" && ticket[field] !== REDACTED_TEXT) {
      patch[field] = REDACTED_TEXT;
    }
  }
  const timeline = scrubTicketTimeline(ticket.timeline, uid);
  if (timeline.changed) patch.timeline = timeline.timeline;
  if (isPlainObject(ticket.diagnostics) && typeof ticket.diagnostics?.deviceInfo === "string") {
    patch.diagnostics = { ...ticket.diagnostics, deviceInfo: DELETED() };
  }
  patch.piiAnonymisedAt = admin.firestore.FieldValue.serverTimestamp();
  patch.updatedAt = admin.firestore.FieldValue.serverTimestamp();
  return patch;
}

/** A quote keeps fee/expiry/branch for accounting; the pin and owner go. */
export function quoteAnonymisationPatch(quote: any): Record<string, any> {
  if (!isPlainObject(quote)) return {};
  if (quote.piiAnonymisedAt != null) return {};
  const patch: Record<string, any> = {
    uid: ANONYMISED_NAME,
    dropLat: DELETED(),
    dropLng: DELETED(),
    dropAddress: DELETED(),
    piiAnonymisedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (mapHasContact(quote.dropContact)) patch.dropContact = DELETED();
  return patch;
}

/**
 * A chat THREAD keeps the display name of every participant in
 * `participantNames[uid]`, repeats it inside a direct-message `title`
 * ("<A> & <B>", written by the Partner chat service) and in
 * `lastMessageSender`. The message subcollection was scrubbed in the first
 * pass; these copies were not, so the name survived on the thread document.
 *
 * Only the deleted member's entries are rewritten; every other participant's
 * name is somebody else's data.
 */
export function chatThreadAnonymisationPatch(chat: any, uid: string): Record<string, any> {
  if (!isPlainObject(chat) || !uid) return {};
  if (chat.piiAnonymisedAt != null) return {};

  const names = isPlainObject(chat.participantNames) ? chat.participantNames : null;
  const previous = names && typeof names[uid] === "string" ? names[uid] : "";
  const patch: Record<string, any> = {};
  let changed = false;

  if (names && previous && previous !== ANONYMISED_NAME) {
    patch.participantNames = { ...names, [uid]: ANONYMISED_NAME };
    changed = true;
  }
  if (typeof chat.title === "string" && previous) {
    const rewritten = chat.title.split(previous).join(ANONYMISED_NAME);
    if (rewritten !== chat.title) {
      patch.title = rewritten;
      changed = true;
    }
  }
  if (typeof chat.lastMessageSender === "string" && previous && chat.lastMessageSender === previous) {
    patch.lastMessageSender = ANONYMISED_NAME;
    changed = true;
  }
  // F8: the thread's preview repeats the last message body. Only the deleted
  // user's own line is redacted; a staff preview is somebody else's text.
  if (
    typeof chat.lastMessageText === "string" &&
    chat.lastMessageText.length > 0 &&
    previous &&
    chat.lastMessageSender === previous
  ) {
    patch.lastMessageText = REDACTED_TEXT;
    changed = true;
  }

  if (!changed) return {};
  patch.piiAnonymisedAt = admin.firestore.FieldValue.serverTimestamp();
  patch.updatedAt = admin.firestore.FieldValue.serverTimestamp();
  return patch;
}

function hasContactValue(value: unknown): boolean {
  return typeof value === "string" ? value.trim().length > 0 : value != null;
}

/**
 * Anonymises every retained copy of a deleted account's personal data.
 *
 * Guarded per collection: one failure is logged and the rest still runs, and
 * the result marks the run incomplete so the caller reports honestly.
 */
export async function anonymiseDeletedUserPii(
  uid: string,
  options: { now?: () => number; budgetMs?: number; pageSize?: number } = {}
): Promise<AnonymisationCounts> {
  if (!uid || typeof uid !== "string") return { ...ZERO };
  const counts: AnonymisationCounts = { ...ZERO };
  const now = options.now ?? (() => Date.now());
  const budgetMs = options.budgetMs ?? 45_000;
  const pageSize = Math.max(1, Math.min(500, options.pageSize ?? 200));
  const deadline = now() + budgetMs;

  const seen = new Set<string>();
  const commit = async (ref: any, patch: Record<string, any>) => {
    try {
      await ref.set(patch, { merge: true });
      return true;
    } catch (err: any) {
      counts.failed += 1;
      console.warn(`[AccountDeletion] PII scrub failed for ${ref?.path || "(unknown)"}:`, err?.message || err);
      return false;
    }
  };

  // ---- photo evidence in Cloud Storage (the objects behind ticket attachments) ----
  // Runs FIRST: a download-token URL makes these objects the most exposed copy
  // of the deleted customer's data (anyone who ever saw the ticket can fetch
  // them, forever, because Storage rules do not apply to token URLs). A failure
  // is RECORDED and reported - never swallowed - but it must not stop the
  // Firestore scrub below, which is the rest of the same erasure.
  try {
    const evidence = await deleteEvidenceForUser(uid);
    counts.evidenceFiles = evidence.filesDeleted;
    counts.evidenceErased = evidence.ok;
    if (!evidence.ok) {
      counts.evidenceFailure = evidence.reason;
      // The erasure is NOT complete: `failed` drives `complete` on the ledger
      // and the trigger's return value, so the run is retried instead of
      // reported as done. The reason stays on the ledger as the marker.
      counts.failed += 1;
    }
  } catch (err: any) {
    counts.evidenceErased = false;
    counts.evidenceFailure = "unexpected";
    counts.failed += 1;
    console.warn(`[AccountDeletion] evidence erasure crashed for ${uid}:`, err?.message || err);
  }

  // ---- orders (also `customerLines`, the address copies and the receipt) ----
  const orderQueries = [
    () => db.collection("orders").where("customerId", "==", uid),
    () => db.collection("orders").where("userId", "==", uid),
  ];
  for (const build of orderQueries) {
    try {
      let cursor: any = null;
      for (;;) {
        if (now() > deadline) {
          counts.remaining += 1;
          break;
        }
        let query: any = build();
        if (typeof query?.orderBy === "function") query = query.orderBy(admin.firestore.FieldPath.documentId());
        if (typeof query?.limit === "function") query = query.limit(pageSize);
        if (cursor && typeof query?.startAfter === "function") query = query.startAfter(cursor);
        const snap = await query.get();
        const docs = snap?.docs || [];
        if (docs.length === 0) break;
        for (const doc of docs) {
          const id = String(doc.id);
          if (seen.has(id)) continue;
          seen.add(id);
          const data = typeof doc.data === "function" ? doc.data() : null;
          const patch = orderAnonymisationPatch(data);
          if (Object.keys(patch).length === 0) {
            counts.skipped += 1;
            continue;
          }
          if (await commit(doc.ref, patch)) counts.orders += 1;
        }
        if (docs.length < pageSize) break;
        cursor = docs[docs.length - 1];
      }
    } catch (err: any) {
      counts.failed += 1;
      console.warn(`[AccountDeletion] order scrub query failed for ${uid}:`, err?.message || err);
    }
  }

  // ---- delivery fee quotes (the customer's own home pin) ----
  try {
    const snap = await db.collection("delivery_fee_quotes").where("uid", "==", uid).limit(500).get();
    for (const doc of snap?.docs || []) {
      const patch = quoteAnonymisationPatch(typeof doc.data === "function" ? doc.data() : null);
      if (Object.keys(patch).length === 0) {
        counts.skipped += 1;
        continue;
      }
      if (await commit(doc.ref, patch)) counts.quotes += 1;
    }
  } catch (err: any) {
    counts.failed += 1;
    console.warn(`[AccountDeletion] quote scrub failed for ${uid}:`, err?.message || err);
  }

  // ---- support tickets (name/phone on the retained case, plus the timeline) ----
  try {
    const snap = await db.collection("support_tickets").where("customerId", "==", uid).limit(500).get();
    for (const doc of snap?.docs || []) {
      const patch = ticketAnonymisationPatch(
        typeof doc.data === "function" ? doc.data() : null,
        uid
      );
      if (Object.keys(patch).length === 0) {
        counts.skipped += 1;
        continue;
      }
      if (await commit(doc.ref, patch)) counts.tickets += 1;
    }
  } catch (err: any) {
    counts.failed += 1;
    console.warn(`[AccountDeletion] ticket scrub failed for ${uid}:`, err?.message || err);
  }

  // ---- chat threads (participant display names + DM title) and messages ----
  try {
    const threads = await db.collection("chats").where("participantIds", "array-contains", uid).limit(100).get();
    for (const thread of threads?.docs || []) {
      const threadData = typeof thread.data === "function" ? thread.data() : null;
      const threadPatch = chatThreadAnonymisationPatch(threadData, uid);
      if (Object.keys(threadPatch).length > 0) {
        if (await commit(thread.ref, threadPatch)) counts.chats += 1;
      }

      const messages = await thread.ref.collection("messages").limit(500).get();
      for (const message of messages?.docs || []) {
        const data = typeof message.data === "function" ? message.data() : null;
        if (!data || data.senderId !== uid) continue;
        if (data.piiAnonymisedAt != null) {
          counts.skipped += 1;
          continue;
        }
        if (
          await commit(message.ref, {
            senderName: ANONYMISED_NAME,
            // F8: the message BODY is customer-authored free text.
            ...(typeof data.text === "string" && data.text.length > 0
              ? { text: REDACTED_TEXT }
              : {}),
            ...(hasContactValue(data.senderEmail) ? { senderEmail: DELETED() } : {}),
            piiAnonymisedAt: admin.firestore.FieldValue.serverTimestamp(),
          })
        ) {
          counts.messages += 1;
        }
      }
    }
  } catch (err: any) {
    counts.failed += 1;
    console.warn(`[AccountDeletion] chat scrub failed for ${uid}:`, err?.message || err);
  }

  // ---- support feedback (F8): the comment is customer free text ----
  try {
    const snap = await db.collection("support_feedback").where("customerId", "==", uid).limit(500).get();
    for (const doc of snap?.docs || []) {
      const data = typeof doc.data === "function" ? doc.data() : null;
      if (!isPlainObject(data) || data.piiAnonymisedAt != null) {
        counts.skipped += 1;
        continue;
      }
      const patch: Record<string, any> = {
        piiAnonymisedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (typeof data.comment === "string" && data.comment.length > 0) patch.comment = REDACTED_TEXT;
      if (await commit(doc.ref, patch)) counts.feedback += 1;
    }
  } catch (err: any) {
    counts.failed += 1;
    console.warn(`[AccountDeletion] feedback scrub failed for ${uid}:`, err?.message || err);
  }

  return counts;
}

/**
 * Runs the scrub, writes the per-uid ledger and the audit row, and returns the
 * counts. Never throws: a cleanup trigger must report, not crash, because the
 * Auth user is already gone by the time this runs.
 */
export async function anonymiseAndAuditDeletedUser(
  uid: string,
  options: { now?: () => number; budgetMs?: number; pageSize?: number } = {}
): Promise<AnonymisationCounts> {
  let counts: AnonymisationCounts = { ...ZERO };
  try {
    counts = await anonymiseDeletedUserPii(uid, options);
  } catch (err: any) {
    counts.failed += 1;
    console.warn(`[AccountDeletion] anonymisation crashed for ${uid}:`, err?.message || err);
  }

  const complete = counts.failed === 0 && counts.remaining === 0;

  try {
    await db
      .collection(ANONYMISATION_LEDGER)
      .doc(uid)
      .set(
        {
          uid,
          completedAt: complete ? admin.firestore.FieldValue.serverTimestamp() : null,
          lastRunAt: admin.firestore.FieldValue.serverTimestamp(),
          complete,
          // Retryable marker: a run that could not prove the Storage erasure
          // says so explicitly, so an operator (or a worker) can query
          // `evidenceRetryPending == true` instead of trusting `complete`.
          evidenceRetryPending: !counts.evidenceErased,
          ...(counts.evidenceErased ? { evidenceRetryExhausted: false } : {}),
          ...counts,
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(`[AccountDeletion] ledger write failed for ${uid}:`, err?.message || err);
  }

  await writeAuditLog({
    action: "account_deletion_pii_anonymised",
    targetType: "user",
    targetId: uid,
    metadata: { ...counts, complete },
  });

  if (!complete) {
    console.warn(
      `[AccountDeletion] PII anonymisation INCOMPLETE for ${uid}:`,
      JSON.stringify(counts)
    );
  }
  return counts;
}
