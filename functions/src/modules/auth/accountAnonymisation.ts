import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { normalizePhone } from "../../core/dropContact";
import { writeAuditLog } from "../audit/auditLog";
import { deleteEvidenceForUser } from "./evidenceStorage";
import { isLiveOrderForErasure } from "./accountDeletion";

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
 *     `cashReceipt` snapshot may carry. Customer-authored free text in
 *     `cancellationReason` is redacted (system strings kept) and a
 *     `requestedBy: customer:<uid>` marker loses the uid. Rider and staff
 *     identifiers are third-party data and are NOT touched by a customer
 *     erasure; the MONEY fields stay untouched.
 *   - order_ratings: the customer's free-text `comment` becomes REDACTED_TEXT.
 *     uid, stars, tags, orderId, branchId, storeId and timestamps stay so the
 *     partner aggregate and its one-rating-per-order rule keep working.
 *   - coin_transactions: actorEmail and the legacy phone key are deleted;
 *     non-empty `notes` are redacted.
 *     `reason` is NOT rewritten (staff-authored by the writer; ownership needs
 *     an owner decision). customerId, delta, balanceAfter, type and all order
 *     links are preserved because restore/idempotency depend on them.
 *   - admin_audit_logs: the ROW-LEVEL actorEmail is KEPT on rows ABOUT or BY the
 *     deleted account. Owner decision 2026-12-09: retaining the actor's identity
 *     is required for accountability. Known-PII metadata keys (including an
 *     `actorEmail` nested inside `metadata`) are still redacted; action,
 *     targetType, targetId, role, createdAt and amounts stay. This job's own
 *     receipt row is excluded, so an audit can never erase its own audit.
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
 * The IDENTITY used to match retained rows (audit `actorEmail`, the legacy coin
 * `phone` key) comes from the Firebase Auth record or from the server-written
 * erasure ledger copy captured earlier. `users/{uid}.email`/`phone` are
 * client-writable display fields and are deliberately NOT used as erasure
 * identity (F1, W22-R5): a throwaway account could otherwise set a victim's
 * email/phone and have the victim's rows redacted and marked as erased.
 *
 * The scrub is IDEMPOTENT (every patch writes the same final values, and a
 * marked order/ticket is only re-patched when a legacy copy of the PII still
 * needs scrubbing) and AUDITED (one `admin_audit_logs` row plus a per-uid
 * ledger document with the counts that were changed).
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

/**
 * The collections whose PII this job owns. A run is not `complete` until every
 * one of them has been scanned to exhaustion (or proven empty), and Storage has
 * confirmed the evidence prefix was erased. An error, a deadline or a page cap
 * marks the scope incomplete — never silently finished.
 */
export const ERASURE_SCOPES = [
  "evidence",
  "orders",
  "quotes",
  "tickets",
  "chats",
  "chat_messages",
  "feedback",
  "ratings",
  "coin_transactions",
  "admin_audit_logs",
] as const;

export type ErasureScope = (typeof ERASURE_SCOPES)[number];

/** Identity copies captured BEFORE the profile is sanitised by the delete trigger. */
export interface AnonymisationIdentifiers {
  email?: string | null;
  phone?: string | null;
}

export interface AnonymisationOptions {
  now?: () => number;
  budgetMs?: number;
  pageSize?: number;
  /** Safety bound on pages per collection; exceeding it is a failure, not a cut-off. */
  maxPages?: number;
  identifiers?: AnonymisationIdentifiers;
  /**
   * True only when the caller authoritatively inspected the Auth identity and
   * established that it has no usable (verified email / OTP phone) copy. This
   * is distinct from an unavailable/empty identifier set, which fails closed:
   * with `identityChecked` the identifier-only sweeps are proven empty instead
   * of permanently incomplete.
   */
  identityChecked?: boolean;
  /**
   * Set only by the delete trigger when a PRIOR run already completed and the
   * profile is sanitised — there are no identifiers left to re-capture.
   */
  resumeCompletedErasure?: boolean;
  /**
   * Per-query resume cursors from a previous incomplete run (ledger
   * `scanCursors`). Keys are `scope:qN`, values are full document paths.
   */
  resumeCursors?: Record<string, string>;
}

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

/** Loyalty ledger rows: actor email and caller notes only; see the patch below. */
export const COIN_EMAIL_FIELD = "actorEmail";
export const COIN_NOTES_FIELD = "notes";

/**
 * Owner-reviewed metadata keys whose NAME alone makes the value PII. These
 * are always redacted on a matched audit row. Generic business keys (notes,
 * comment, description, message, role, amount, reason) are kept unless their
 * VALUE actually looks like an email, a phone number or the deleted uid.
 */
export const AUDIT_METADATA_IDENTIFIER_KEYS = [
  "email",
  "phone",
  "customerEmail",
  "customerPhone",
  "actorEmail",
] as const;

/** Values in free-text keys are redacted only when they carry an identifier. */
const EMAIL_VALUE = /@[a-z0-9.-]+\.[a-z]{2,}/i;
const PHONE_VALUE = /(?:\+?\d[\d\s().-]{6,}\d)/;

function valueCarriesIdentifier(value: unknown, uid: string): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text) return false;
  if (uid && text === uid) return true;
  return EMAIL_VALUE.test(text) || PHONE_VALUE.test(text);
}

/** Rows written by this scrub are the erasure receipt and must never be edited. */
export const ERASURE_RECEIPT_ACTION = "account_deletion_pii_anonymised";

/**
 * `cancellationReason` is free text on customer-initiated cancellations, but
 * several system writers use fixed machine strings that downstream refund
 * logic keys on. Only those exact strings are kept; anything else is redacted.
 */
export const ORDER_SYSTEM_CANCELLATION_REASONS = [
  "order_cancelled",
  "payment_not_completed",
  "checkout_draft_replaced",
] as const;

/** The opaque requester marker is kept, with the deleted uid removed from it. */
export const ANONYMISED_REQUESTER = "customer:anonymised";

export interface AnonymisationCounts {
  orders: number;
  quotes: number;
  tickets: number;
  chats: number;
  messages: number;
  /** support_feedback rows whose customer-authored comment was redacted. */
  feedback: number;
  /** order_ratings rows whose comment/name/phone was redacted. */
  ratings: number;
  /** coin_transactions rows whose actor/contact/free-text PII was redacted. */
  coinTransactions: number;
  /** admin_audit_logs rows whose actor/target/metadata PII was redacted. */
  auditLogs: number;
  /** Storage objects deleted from `support-evidence/{uid}/` (evidence photos). */
  evidenceFiles: number;
  /**
   * True when Storage CONFIRMED the evidence prefix was erased (0 files is a
   * success: nothing was uploaded). False means erasure is NOT proven complete.
   */
  evidenceErased: boolean;
  /** Retryable failure reason when the evidence deletion could not be proven. */
  evidenceFailure: string | null;
  /** Scans that finished to exhaustion; `complete` requires every ERASURE_SCOPE. */
  completedScopes: ErasureScope[];
  /** Scans that failed, hit a deadline or hit a page cap — never silent. */
  incompleteScopes: ErasureScope[];
  /** Live orders whose PII scrub was deferred until fulfilment closes. */
  deferredLiveOrders: number;
  /**
   * True ONLY when live-order deferral is the SOLE reason this run is incomplete
   * (no failed scopes/writes and no orders cursor/page-cap truncation).
   */
  liveOrderDeferral: boolean;
  skipped: number;
  failed: number;
  remaining: number;
  /** Resume cursors for queries that did not finish this run (scope:qN -> path). */
  scanCursors?: Record<string, string>;
}

const ZERO: Omit<AnonymisationCounts, "completedScopes" | "incompleteScopes"> = {
  orders: 0,
  quotes: 0,
  tickets: 0,
  chats: 0,
  messages: 0,
  feedback: 0,
  ratings: 0,
  coinTransactions: 0,
  auditLogs: 0,
  evidenceFiles: 0,
  evidenceErased: false,
  evidenceFailure: null,
  deferredLiveOrders: 0,
  liveOrderDeferral: false,
  skipped: 0,
  failed: 0,
  remaining: 0,
};

function freshCounts(): AnonymisationCounts {
  return { ...ZERO, completedScopes: [], incompleteScopes: [] };
}

const DELETED = () => FieldValue.delete();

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
 * Customer-erasure additions. Staff/rider identifiers (`verifiedByStaff`,
 * `walkInActorUid`, `staffName`, staff-shaped `requestedBy`, riderName/Phone)
 * are THIRD-PARTY data and are deliberately left byte-identical here; erasing
 * a staff account is a separate decision with its own retention rules.
 */
function customerOrderPatch(order: Record<string, any>, uid: string): Record<string, any> {
  const patch: Record<string, any> = {};
  if (
    typeof order.cancellationReason === "string" &&
    order.cancellationReason.length > 0 &&
    order.cancellationReason !== REDACTED_TEXT &&
    !ORDER_SYSTEM_CANCELLATION_REASONS.includes(order.cancellationReason as any)
  ) {
    patch.cancellationReason = REDACTED_TEXT;
  }
  if (uid && order.requestedBy === `customer:${uid}`) {
    patch.requestedBy = ANONYMISED_REQUESTER;
  }
  return patch;
}

/**
 * The merge patch that anonymises ONE order.
 *
 * Returns `{}` when there is nothing left to do, so callers can treat an empty
 * patch as "nothing to do" and the whole job is re-runnable. Documents scrubbed
 * by an OLDER version are already marked but can still carry the copies this
 * version owns (address maps, customer snapshot, line notes, receipt PII,
 * consent); like the marked-ticket repair path, those are still returned by a
 * re-run — without rewriting the marker — so the job settles once they are gone.
 */
export function orderAnonymisationPatch(order: any, uid = ""): Record<string, any> {
  if (!isPlainObject(order)) return {};
  const alreadyMarked = order.piiAnonymisedAt != null;

  const patch: Record<string, any> = customerOrderPatch(order, uid);

  for (const field of ORDER_PII_FIELDS) {
    if (field in order) patch[field] = DELETED();
  }

  for (const field of ["address", "deliveryAddress", "dropAddress", "customerAddress"] as const) {
    // EMPTY map, not `{anonymised:true}`: under `set(..., {merge:true})` the
    // Admin SDK masks LEAF paths, so a non-empty marker only adds that key and
    // leaves line1/phone/lat/lng in place. An empty map masks the parent path
    // and replaces the whole address map. An already-empty map needs no write
    // (keeps a marked, already-repaired order a true no-op).
    if (field in order && !(isPlainObject(order[field]) && Object.keys(order[field]).length === 0)) {
      patch[field] = {};
    }
  }

  // A `customer` snapshot map (older paid orders) keeps only nothing personal.
  if (isPlainObject(order.customer) && Object.keys(order.customer).length > 0) {
    patch.customer = {};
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
    const receiptPatch: Record<string, any> = {};
    for (const field of ["customerName", "customerPhone", "customerEmail", "address", "deliveryAddress"] as const) {
      if (field in (order.cashReceipt as any)) receiptPatch[field] = DELETED();
    }
    // A merge-set with nested delete sentinels removes exactly the PII leaves
    // while preserving the tax amounts (an empty map would erase the receipt).
    if (Object.keys(receiptPatch).length > 0) patch.cashReceipt = receiptPatch;
  }

  // Consent is personal: a deleted account cannot be opted in.
  if (order.whatsappOptIn === true || "whatsappOptInAt" in order) {
    patch.whatsappOptIn = false;
    if ("whatsappOptInAt" in order) patch.whatsappOptInAt = DELETED();
  }

  if (!alreadyMarked) {
    patch.piiAnonymisedAt = FieldValue.serverTimestamp();
    patch.updatedAt = FieldValue.serverTimestamp();
  }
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
    if (typeof copy.message === "string" && copy.message.length > 0 && copy.message !== REDACTED_TEXT) {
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

  // Free-text scrubs also run on ALREADY-MARKED tickets: earlier versions of
  // this module stamped the marker while leaving subject/description/timeline
  // names behind, and a re-run must finish that erasure (same rationale as the
  // attachment repair above).
  const alreadyMarked = ticket.piiAnonymisedAt != null;
  // Identity fields are repaired on marked tickets too: an earlier version
  // stamped the marker while leaving name/phone/email (and diagnostics)
  // behind, and gating these on `!alreadyMarked` left that PII forever.
  if ("customerName" in ticket && ticket.customerName !== ANONYMISED_NAME) {
    patch.customerName = ANONYMISED_NAME;
  }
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
  if (alreadyMarked) {
    return patch;
  }
  patch.piiAnonymisedAt = FieldValue.serverTimestamp();
  patch.updatedAt = FieldValue.serverTimestamp();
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
    piiAnonymisedAt: FieldValue.serverTimestamp(),
  };
  if (mapHasContact(quote.dropContact)) patch.dropContact = DELETED();
  return patch;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
 *
 * The `piiAnonymisedAt` marker is NOT a gate: a thread an older build marked
 * while a name copy survived is repaired on the next pass. It is only STAMPED
 * once the fields this job owns are verified clean on the projected document,
 * so the marker never promises more than the scrub delivered.
 */
export function chatThreadAnonymisationPatch(chat: any, uid: string): Record<string, any> {
  if (!isPlainObject(chat) || !uid) return {};

  const names = isPlainObject(chat.participantNames) ? chat.participantNames : null;
  const previous = names && typeof names[uid] === "string" ? names[uid] : "";
  // Only a REAL name can be attributed to the deleted user. On a re-run the
  // stored value is already the placeholder, and "Deleted User" must not be
  // treated as a name to redact elsewhere.
  const attributable = !!previous && previous !== ANONYMISED_NAME;
  const next: Record<string, any> = { ...chat };
  const patch: Record<string, any> = {};

  if (names && attributable) {
    // Nested-map merge, NOT a dotted key: `set(..., {merge:true})` treats a
    // `"participantNames.<uid>"` key as a literal field name rather than a
    // nested field path, leaving `participantNames[uid]` with the old name.
    // Under merge, a nested map replaces only this participant's entry and
    // preserves every other participant's name (no whole-map snapshot clobber).
    next.participantNames = { ...names, [uid]: ANONYMISED_NAME };
    patch.participantNames = { [uid]: ANONYMISED_NAME };
  }
  if (typeof chat.title === "string" && attributable) {
    // Only exact ` & `-delimited segments: unanchored replace would mangle
    // another participant whose name merely contains `previous` ("Ada"/"Adam").
    const segments = chat.title.split(" & ");
    const matchingIndexes = segments
      .map((segment, index) => (segment === previous ? index : -1))
      .filter((index) => index >= 0);
    let rewritten = chat.title;
    if (matchingIndexes.length === 1) {
      rewritten = segments
        .map((segment) => (segment === previous ? ANONYMISED_NAME : segment))
        .join(" & ");
    } else if (matchingIndexes.length > 1) {
      // Two participants share a display name. participantIds order mirrors
      // the title's "A & B" order, so rewrite only the deleted user's slot;
      // without that mapping, leaving the title untouched is safer than
      // mislabelling a surviving participant.
      const ids = Array.isArray(chat.participantIds)
        ? chat.participantIds.filter((id: unknown) => typeof id === "string")
        : [];
      const deletedSlot = ids.indexOf(uid);
      if (deletedSlot >= 0 && segments[deletedSlot] === previous) {
        const copy = [...segments];
        copy[deletedSlot] = ANONYMISED_NAME;
        rewritten = copy.join(" & ");
      }
    }
    if (rewritten === chat.title) {
      // Whole-word occurrences the ` & ` rule cannot reach ("Chat with Ada").
      // Word boundaries keep "Adam" intact when the deleted user was "Ada".
      // When the same name appears more than once and no participant slot can
      // attribute it, replace ALL occurrences: leaving the deleted user's name
      // in the title forever is a worse privacy failure than relabelling a
      // survivor who shares the same display name (their own entry in
      // `participantNames` is still preserved).
      const pattern = new RegExp(`\\b${escapeRegExp(previous)}\\b`, "g");
      rewritten = chat.title.replace(pattern, ANONYMISED_NAME);
    }
    if (rewritten !== chat.title) {
      next.title = rewritten;
      patch.title = rewritten;
    }
  }
  if (typeof chat.lastMessageSender === "string" && attributable && chat.lastMessageSender === previous) {
    next.lastMessageSender = ANONYMISED_NAME;
    patch.lastMessageSender = ANONYMISED_NAME;
  }
  // F8: the thread's preview repeats the last message body. Only the deleted
  // user's own line is redacted; a staff preview is somebody else's text.
  if (
    typeof chat.lastMessageText === "string" &&
    chat.lastMessageText.length > 0 &&
    chat.lastMessageText !== REDACTED_TEXT &&
    attributable &&
    chat.lastMessageSender === previous
  ) {
    next.lastMessageText = REDACTED_TEXT;
    patch.lastMessageText = REDACTED_TEXT;
  }

  if (Object.keys(patch).length === 0) return {};
  if (!chatThreadCarriesOwnedPii(next, uid, previous)) {
    patch.piiAnonymisedAt = FieldValue.serverTimestamp();
    patch.updatedAt = FieldValue.serverTimestamp();
  }
  return patch;
}

/** True while a thread still carries a name copy this job owns. */
function chatThreadCarriesOwnedPii(
  chat: Record<string, any>,
  uid: string,
  previousName: string
): boolean {
  const names = isPlainObject(chat.participantNames) ? chat.participantNames : null;
  // Any surviving non-placeholder entry is still owned PII (including a
  // malformed non-string value): the marker is only stamped once the uid's
  // entry is actually the anonymised placeholder.
  if (
    names &&
    names[uid] != null &&
    names[uid] !== "" &&
    names[uid] !== ANONYMISED_NAME
  ) {
    return true;
  }
  if (!previousName || previousName === ANONYMISED_NAME) return false;
  if (typeof chat.title === "string") {
    const pattern = new RegExp(`\\b${escapeRegExp(previousName)}\\b`);
    if (pattern.test(chat.title)) return true;
  }
  if (chat.lastMessageSender === previousName) return true;
  return false;
}

/**
 * One customer-authored MESSAGE. The first pass cleared `senderName`, the body
 * and `senderEmail`; the image URL, the order-reference customer name and the
 * ticket-reference title are the same person's data and survived it.
 *
 * Idempotent without the marker gate: the patch is rebuilt from the current
 * document every run, so a message an older build marked while these copies
 * remained is still repaired. The marker is only written when the projected
 * document is verified clean.
 */
export function chatMessageAnonymisationPatch(message: any, uid: string): Record<string, any> {
  if (!uid || !isPlainObject(message) || message.senderId !== uid) return {};

  const next: Record<string, any> = { ...message };
  const patch: Record<string, any> = {};

  if (next.senderName !== ANONYMISED_NAME) {
    next.senderName = ANONYMISED_NAME;
    patch.senderName = ANONYMISED_NAME;
  }
  if (typeof next.text === "string" && next.text.length > 0 && next.text !== REDACTED_TEXT) {
    next.text = REDACTED_TEXT;
    patch.text = REDACTED_TEXT;
  }
  if (hasContactValue(next.senderEmail)) {
    delete next.senderEmail;
    patch.senderEmail = DELETED();
  }
  // A chat image is the customer's own upload; its URL outlives the object.
  if (hasContactValue(next.imageUrl)) {
    delete next.imageUrl;
    patch.imageUrl = DELETED();
  }
  if (isPlainObject(next.orderReference) && hasContactValue(next.orderReference.customerName)) {
    next.orderReference = { ...next.orderReference };
    delete next.orderReference.customerName;
    patch.orderReference = { customerName: DELETED() };
  }
  if (isPlainObject(next.ticketReference) && hasContactValue(next.ticketReference.title)) {
    next.ticketReference = { ...next.ticketReference };
    delete next.ticketReference.title;
    patch.ticketReference = { title: DELETED() };
  }

  if (Object.keys(patch).length === 0) return {};
  if (!messageCarriesOwnedPii(next)) {
    patch.piiAnonymisedAt = FieldValue.serverTimestamp();
  }
  return patch;
}

/** True while a message still carries PII this job owns. */
function messageCarriesOwnedPii(message: Record<string, any>): boolean {
  if (!isPlainObject(message)) return true;
  if (message.senderName !== ANONYMISED_NAME) return true;
  if (typeof message.text === "string" && message.text.length > 0 && message.text !== REDACTED_TEXT) {
    return true;
  }
  if (hasContactValue(message.senderEmail)) return true;
  if (hasContactValue(message.imageUrl)) return true;
  if (message.orderReference != null) {
    if (!isPlainObject(message.orderReference)) return true;
    if (hasContactValue(message.orderReference.customerName)) return true;
  }
  if (message.ticketReference != null) {
    if (!isPlainObject(message.ticketReference)) return true;
    if (hasContactValue(message.ticketReference.title)) return true;
  }
  return false;
}

/**
 * `order_ratings/{orderId}` is server-written and stores the customer's comment
 * verbatim. ONLY that free text is redacted: the row itself, its uid, its star
 * count, tags, order/branch links and timestamps are the partner's aggregate
 * and the one-rating-per-order idempotency key, so none of them may change.
 */
export function ratingAnonymisationPatch(rating: any, uid: string): Record<string, any> {
  if (!uid || !isPlainObject(rating) || rating.piiAnonymisedAt != null) return {};
  if (rating.uid !== uid && rating.customerId !== uid) return {};

  // No comment means no PII: do not write a marker or count a scrub on a row
  // that was already clean. A re-run simply skips it as `skipped`.
  if (typeof rating.comment !== "string" || rating.comment === REDACTED_TEXT) return {};
  return {
    comment: REDACTED_TEXT,
    piiAnonymisedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Loyalty rows are accounting: the actor's email and legacy phone key are
 * deleted and the caller's free-text notes are redacted. `reason` is written by STAFF (customerCoins.ts)
 * and is left alone until an owner decides it is customer-authored; every id,
 * amount, type and order link is preserved because restore/idempotency depend
 * on them. A marked row is skipped, so a second run is a no-op.
 */
export function coinTransactionAnonymisationPatch(transaction: any, _uid = ""): Record<string, any> {
  if (!isPlainObject(transaction) || transaction.piiAnonymisedAt != null) return {};

  const patch: Record<string, any> = {};
  if (transaction[COIN_EMAIL_FIELD] != null) patch[COIN_EMAIL_FIELD] = DELETED();
  // Legacy welcome-bonus rows keyed the ledger by a raw phone number.
  if (transaction.phone != null) patch.phone = DELETED();
  if (typeof transaction[COIN_NOTES_FIELD] === "string" && transaction[COIN_NOTES_FIELD].length > 0) {
    patch[COIN_NOTES_FIELD] = REDACTED_TEXT;
  }
  if (Object.keys(patch).length === 0) return {};
  patch.piiAnonymisedAt = FieldValue.serverTimestamp();
  patch.updatedAt = FieldValue.serverTimestamp();
  return patch;
}

/**
 * Audit rows keep the EVENT: action, targetType, targetId, role, createdAt,
 * amounts AND the row-level actorEmail. Owner decision 2026-12-09 retains the
 * actor's identity for accountability. Only known-PII metadata keys (including
 * a nested `actorEmail`) are redacted on rows BY or ABOUT the deleted account.
 * This job's OWN receipt row is excluded — an erasure must not erase its audit.
 */
export function auditLogAnonymisationPatch(
  log: any,
  uid = "",
  identifiers: AnonymisationIdentifiers = {}
): Record<string, any> {
  if (!uid || !isPlainObject(log) || log.piiAnonymisedAt != null) return {};
  if (log.action === ERASURE_RECEIPT_ACTION) return {};
  // A non-null actorEmail alone is NOT proof this row belongs to the deleted
  // account: another staff member's email must never be erased. The identity
  // comes from the Auth record (or its ledger copy), never the profile.
  const knownEmail =
    typeof identifiers.email === "string" ? identifiers.email.trim().toLowerCase() : "";
  const actorEmail =
    typeof log.actorEmail === "string" ? log.actorEmail.trim().toLowerCase() : "";
  const belongsToDeleted =
    log.actorUid === uid ||
    log.targetId === uid ||
    (!!knownEmail && actorEmail === knownEmail);
  if (!belongsToDeleted) return {};

  const patch: Record<string, any> = {
    piiAnonymisedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  // The row-level actorEmail is deliberately NOT deleted: owner decision
  // 2026-12-09 keeps the actor identifiable for audit accountability. Only an
  // `actorEmail` nested in metadata is PII to redact (see the loop below).

  if (isPlainObject(log.metadata)) {
    const metadata: Record<string, any> = { ...log.metadata };
    let changed = false;
    for (const key of AUDIT_METADATA_IDENTIFIER_KEYS) {
      if (key in metadata && metadata[key] != null) {
        metadata[key] = REDACTED_TEXT;
        changed = true;
      }
    }
    // Generic keys keep their business context unless the VALUE carries an
    // email/phone or the deleted uid (e.g. "call 98000 00001", "owner=uid").
    for (const key of Object.keys(metadata)) {
      if ((AUDIT_METADATA_IDENTIFIER_KEYS as readonly string[]).includes(key)) continue;
      if (valueCarriesIdentifier(metadata[key], uid)) {
        metadata[key] = REDACTED_TEXT;
        changed = true;
      }
    }
    if (changed) patch.metadata = metadata;
  }
  return patch;
}

export interface DeletedAccountContext {
  identifiers: AnonymisationIdentifiers;
  /** Copies persisted by an earlier run, before the profile was sanitised. */
  ledgerIdentifiers: AnonymisationIdentifiers;
  /** The profile has already been sanitised by an earlier deletion run. */
  isDeleted: boolean;
  /** That earlier run proved full coverage; a re-run has nothing new to find. */
  previouslyComplete: boolean;
  /**
   * The ledger records that Auth identity was authoritatively inspected and
   * had no usable email/phone (distinct from "identity unavailable").
   */
  identityChecked: boolean;
}

function hasIdentifier(value: AnonymisationIdentifiers): boolean {
  return !!(
    (typeof value.email === "string" && value.email.trim()) ||
    (typeof value.phone === "string" && value.phone.trim())
  );
}

function readIdentity(data: unknown): AnonymisationIdentifiers {
  if (!isPlainObject(data)) return {};
  return {
    email: typeof data.email === "string" ? data.email.trim() : null,
    phone: typeof data.phone === "string" ? data.phone.trim() : null,
  };
}

/**
 * Normalises an identity captured from the Firebase Auth record (F1, W22-R5).
 *
 * The Auth record is the ONLY trusted identity source for an erasure match.
 * `users/{uid}.email`/`phone` (and `customers/{uid}`) are CLIENT-writable
 * display data: firestore.rules lets the owner edit their own profile, so a
 * throwaway account could set a victim's email/phone, be deleted, and make
 * this job redact the VICTIM's audit/coin rows and mark them
 * `piiAnonymisedAt` so the victim's own later erasure skips them.
 *
 * The phone is normalised to the E.164 form the ledger writers store;
 * `identityPhoneVariants` covers the legacy spellings of the same number.
 */
export function normaliseAuthIdentity(
  identity: AnonymisationIdentifiers = {}
): AnonymisationIdentifiers {
  const email = typeof identity.email === "string" ? identity.email.trim().toLowerCase() : "";
  const rawPhone = typeof identity.phone === "string" ? identity.phone.trim() : "";
  const phone = rawPhone ? normalizePhone(rawPhone) ?? rawPhone.replace(/[^\d+]/g, "") : "";
  return {
    email: email || null,
    phone: phone || null,
  };
}

/**
 * Every spelling a historical writer may have stored for one phone number:
 * the normalised E.164 value, bare digits, and the Indian national number.
 * The ledger query must try each, because an exact-equality Firestore query
 * cannot normalise stored values itself.
 */
export function identityPhoneVariants(phone: string | null | undefined): string[] {
  const normalised = normaliseAuthIdentity({ phone }).phone ?? "";
  if (!normalised) return [];
  const digits = normalised.replace(/\D/g, "");
  const variants = new Set<string>([normalised]);
  if (digits) variants.add(digits);
  if (digits.length === 12 && digits.startsWith("91")) variants.add(digits.slice(2));
  return [...variants];
}

/** Email spellings to query: stored actor emails may differ only by case. */
export function identityEmailVariants(email: string | null | undefined): string[] {
  const trimmed = typeof email === "string" ? email.trim() : "";
  if (!trimmed) return [];
  return [...new Set([trimmed, trimmed.toLowerCase()])];
}

/**
 * Reads the identity copies for a deleted account.
 *
 * F1 (W22-R5): identity comes from the Auth record (`authIdentity`, supplied by
 * the `auth.user().onDelete` trigger) or from the server-written erasure
 * ledger captured by an earlier run. The `users/{uid}` document is read ONLY
 * for the server-owned `isDeleted` marker (and `customers/{uid}` is not read at
 * all): their email/phone fields are client-writable and must never decide
 * which retained rows belong to the deleted person.
 */
export async function readDeletedAccountContext(
  uid: string,
  authIdentity: AnonymisationIdentifiers = {}
): Promise<DeletedAccountContext> {
  const result: DeletedAccountContext = {
    identifiers: {},
    ledgerIdentifiers: {},
    isDeleted: false,
    previouslyComplete: false,
    identityChecked: false,
  };
  if (!uid) return result;

  // The Auth record is the trusted identity. A caller without it (the
  // reconciliation sweep, where the Auth user is already gone) gets nothing
  // here and must rely on the ledger copy below - never on the profile.
  result.identifiers = normaliseAuthIdentity(authIdentity);

  try {
    const snap: any = await db.collection("users").doc(uid).get();
    const data = typeof snap?.data === "function" ? snap.data() : null;
    result.isDeleted = isPlainObject(data) && data.isDeleted === true;
  } catch (err: any) {
    console.warn(`[AccountDeletion] could not read user profile state for ${uid}:`, err?.message || err);
  }

  try {
    const ledger: any = await db.collection(ANONYMISATION_LEDGER).doc(uid).get();
    const data = typeof ledger?.data === "function" ? ledger.data() : null;
    result.previouslyComplete = data?.complete === true;
    result.ledgerIdentifiers = readIdentity(data?.identifiers);
    result.identityChecked = data?.identityChecked === true;
  } catch (err: any) {
    console.warn(`[AccountDeletion] could not read erasure ledger for ${uid}:`, err?.message || err);
  }
  return result;
}

/**
 * Persist the captured copies on the ledger BEFORE the profile is sanitised.
 * A later run whose user/customer reads are gone can still find phone/email-only
 * coin and audit rows. The copies are removed once the erasure is complete, and
 * the reconciliation sweep removes them after a bounded window even when it
 * never completes (a captured identity must not live forever).
 *
 * `identifiersCapturedAt` is the FIRST capture: a retry must not restart the
 * retention clock, so an existing stamp is preserved.
 */
export async function persistErasureIdentifiers(
  uid: string,
  identifiers: AnonymisationIdentifiers,
  options: { identityChecked?: boolean } = {}
): Promise<boolean> {
  const hasCopies = hasIdentifier(identifiers);
  const identityChecked = options.identityChecked === true;
  if (!uid || (!hasCopies && !identityChecked)) return true;
  const ref = db.collection(ANONYMISATION_LEDGER).doc(uid);
  let capturedAt: any = FieldValue.serverTimestamp();
  let alreadyComplete = false;
  try {
    const snap: any = await ref.get();
    const data = typeof snap?.data === "function" ? snap.data() : null;
    const existing = data?.identifiersCapturedAt;
    if (existing != null) capturedAt = existing;
    alreadyComplete = data?.complete === true;
  } catch {
    // Best effort: a failed read only means the clock may restart once.
  }
  if (alreadyComplete) {
    // A proven erasure has nothing left to find with these copies; keeping
    // them would resurrect the identity after completion.
    try {
      await ref.set(
        {
          identifiers: FieldValue.delete(),
          identifiersCapturedAt: FieldValue.delete(),
          identityChecked: FieldValue.delete(),
        },
        { merge: true }
      );
    } catch (err: any) {
      console.warn(`[AccountDeletion] could not clear stale identifiers for ${uid}:`, err?.message || err);
    }
    return true;
  }
  try {
    await ref.set(
      {
        uid,
        ...(hasCopies
          ? {
              identifiers: {
                email: identifiers.email ?? null,
                phone: identifiers.phone ?? null,
              },
              identifiersCapturedAt: capturedAt,
            }
          : {}),
        // Persist the "checked and genuinely empty" fact before the profile is
        // sanitised, so a retry/sweep can distinguish it from unavailable data.
        ...(identityChecked ? { identityChecked: true } : {}),
        // The row must stay discoverable by the reconciliation sweep even if
        // this process dies before the anonymisation writes its own ledger
        // fields - otherwise the captured identity would never be swept.
        complete: false,
        lastRunAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  } catch (err: any) {
    console.warn(`[AccountDeletion] could not persist identifiers for ${uid}:`, err?.message || err);
    return false;
  }
}

function hasContactValue(value: unknown): boolean {
  return typeof value === "string" ? value.trim().length > 0 : value != null;
}

interface PageBudget {
  /** Pages read across ALL queries in one scope, not one query each. */
  used: number;
}

interface CollectionScan {
  /** Stable label used for dedupe keys and the completeness gate. */
  scope: ErasureScope;
  /** Resume-cursor identity for THIS query (`scope:qN`). */
  cursorKey: string;
  /** Persisted last fully processed document path, when resuming. */
  resumePath?: string;
  /** Called with the new path, or null when the query is exhausted. */
  onCursor: (path: string | null) => void;
  build: () => any;
  onDoc: (doc: any) => Promise<void> | void;
  seen: Set<string>;
  pageSize: number;
  maxPages: number;
  now: () => number;
  deadline: number;
  counts: AnonymisationCounts;
  pageBudget: PageBudget;
}

/** One place that flips a scope to incomplete, so no caller can forget `remaining`. */
function markScopeIncomplete(
  counts: AnonymisationCounts,
  scope: ErasureScope,
  reason: string
): void {
  // A scope can be tentatively completed by an early empty scan and then
  // fail (e.g. a later page, a missing identifier, a truncated thread walk).
  // Keep the two lists disjoint so the ledger never records both.
  counts.completedScopes = counts.completedScopes.filter((entry) => entry !== scope);
  if (!counts.incompleteScopes.includes(scope)) counts.incompleteScopes.push(scope);
  counts.remaining += 1;
  console.warn(`[AccountDeletion] PII scope ${scope} incomplete (${reason})`);
}

/**
 * Keyset walk of ONE equality-filtered query. `pageSize + 1` rows are read so an
 * over-sized page PROVES there is more: hitting the deadline, the page cap or a
 * cursor that makes no progress marks the scope incomplete instead of quietly
 * treating the first N rows as the whole collection.
 */
/**
 * Validate a persisted cursor path (`collection/doc` or a nested
 * `collection/doc/collection/doc`). Any odd/empty/dot segment is rejected: a
 * malformed cursor must fail closed, never resume from a guessed place.
 */
function parseCursorPath(raw: string | undefined): { parent: string; id: string } | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw.split("/");
  if (parts.length < 2 || parts.length % 2 !== 0) return null;
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return { parent: parts.slice(0, -1).join("/"), id: parts[parts.length - 1] };
}

async function scanCollection(scan: CollectionScan): Promise<void> {
  const { scope, build, onDoc, seen, pageSize, maxPages, now, deadline, counts, pageBudget } = scan;
  const complete = () => {
    if (!counts.incompleteScopes.includes(scope) && !counts.completedScopes.includes(scope)) {
      counts.completedScopes.push(scope);
    }
  };
  const incomplete = (reason: string) => markScopeIncomplete(counts, scope, reason);

  let cursor: any = null;
  let lastPath: string | null = null;
  try {
    // RESUME: rebuild the DocumentSnapshot from the persisted PATH through
    // collection().doc() (every fake implements that, unlike a top-level
    // db.doc()). A missing/unreadable/invalid cursor fails the SCOPE closed and
    // keeps the entry, so the sweep escalates instead of silently restarting
    // from the head for ever.
    if (scan.resumePath) {
      const parsed = parseCursorPath(scan.resumePath);
      if (!parsed) {
        incomplete("cursor-invalid");
        return;
      }
      let snap: any;
      try {
        snap = await db.collection(parsed.parent).doc(parsed.id).get();
      } catch {
        incomplete("cursor-read-failed");
        return;
      }
      if (!snap || snap.exists === false) {
        incomplete("cursor-doc-missing");
        return;
      }
      cursor =
        snap.ref && snap.id
          ? snap
          : { ...snap, id: parsed.id, ref: { id: parsed.id, path: scan.resumePath }, path: scan.resumePath };
    }
    for (;;) {
      if (pageBudget.used >= maxPages) {
        if (lastPath) scan.onCursor(lastPath);
        incomplete("page-cap");
        return;
      }
      if (now() > deadline) {
        if (lastPath) scan.onCursor(lastPath);
        incomplete("deadline");
        return;
      }
      let query: any = build();
      const supportsStartAfter = typeof query?.startAfter === "function";
      // An equality-filtered Firestore query is ALREADY in document-id order.
      // Adding orderBy(__name__) would require a new composite index on every
      // collection; startAfter(DocumentSnapshot) keysets off that default order.
      if (typeof query?.limit === "function") query = query.limit(pageSize + 1);
      if (cursor && typeof query?.startAfter === "function") query = query.startAfter(cursor);
      pageBudget.used += 1;

      const failedBeforePage = counts.failed;
      const snap: any = await query.get();
      const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
      if (docs.length === 0) {
        scan.onCursor(null);
        complete();
        return;
      }
      const pageDocs = docs.length > pageSize ? docs.slice(0, pageSize) : docs;
      let fresh = 0;
      for (const doc of pageDocs) {
        const path = String(doc?.ref?.path ?? doc?.path ?? doc?.id ?? "");
        const key = `${scope}:${path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        fresh += 1;
        await onDoc(doc);
      }
      if (docs.length <= pageSize) {
        scan.onCursor(null);
        complete();
        return;
      }
      if (fresh === 0) {
        // Sibling queries against the same collection (orders by customerId +
        // userId, ratings by uid + customerId) overlap by design: modern docs
        // carry both fields. Once a customer has more than one page of rows,
        // the second query's first page can be entirely already-seen — the
        // keyset cursor still advances, so this is NOT "no progress". Only a
        // query without startAfter would repeat the same page forever.
        if (!supportsStartAfter) {
          incomplete("cursor-made-no-progress");
          return;
        }
      }
      // A PAGE THAT SWALLOWED A WRITE FAILURE MUST NOT ADVANCE THE CURSOR:
      // commit/apply count the failure in `counts.failed`, and advancing would
      // resume PAST a row that was never scrubbed. Keep the previous cursor.
      if (counts.failed > failedBeforePage) {
        incomplete("page-failed");
        return;
      }
      const path = String(
        pageDocs[pageDocs.length - 1]?.ref?.path ?? pageDocs[pageDocs.length - 1]?.path ?? ""
      );
      lastPath = path || lastPath;
      if (lastPath) scan.onCursor(lastPath);
      cursor = pageDocs[pageDocs.length - 1];
    }
  } catch (err: any) {
    counts.failed += 1;
    incomplete("query-error");
    console.warn(`[AccountDeletion] PII scan ${scope} failed:`, err?.message || err);
  }
}

/**
 * Anonymises every retained copy of a deleted account's personal data.
 *
 * Guarded per collection: one failure is logged and the rest still runs, and
 * the result marks the run incomplete so the caller reports honestly.
 */
export async function anonymiseDeletedUserPii(
  uid: string,
  options: AnonymisationOptions = {}
): Promise<AnonymisationCounts> {
  if (!uid || typeof uid !== "string") return freshCounts();
  const counts = freshCounts();
  // Keep every UNTOUCHED resume entry: a scope that could not run (deadline,
  // missing cursor doc) must not silently DROP the pointer on the ledger write.
  counts.scanCursors = { ...(options.resumeCursors ?? {}) };
  const now = options.now ?? (() => Date.now());
  const budgetMs = options.budgetMs ?? 45_000;
  const pageSize = Math.max(1, Math.min(500, options.pageSize ?? 200));
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 50));
  const deadline = now() + budgetMs;
  // Fail closed by DEFAULT: an absent identifier set is the same as an empty
  // one unless this is a re-run of an already-proven erasure. Direct backfill
  // callers cannot silently skip the phone/email-only sweeps.
  const resumeCompletedErasure = options.resumeCompletedErasure === true;
  const identifiersProvided = options.identifiers !== undefined || !resumeCompletedErasure;
  const identityChecked = options.identityChecked === true;
  const identifiers = options.identifiers ?? {};
  const seen = new Set<string>();
  const pageBudgets = new Map<ErasureScope, PageBudget>();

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

  const scanQueriesPerScope = new Map<ErasureScope, number>();
  const scan = (
    scope: ErasureScope,
    build: () => any,
    onDoc: (doc: any) => Promise<void> | void,
    sharedBudget = false
  ) => {
    let budget: PageBudget = { used: 0 };
    if (sharedBudget) {
      let shared = pageBudgets.get(scope);
      if (!shared) {
        shared = budget;
        pageBudgets.set(scope, shared);
      }
      budget = shared;
    }
    // A stable per-scope query index (`scope:qN`) identifies the cursor across
    // runs. Within one code version the scan order is fixed; the key names no
    // field VALUES and no identity, only positions in this module's code.
    const index = scanQueriesPerScope.get(scope) ?? 0;
    scanQueriesPerScope.set(scope, index + 1);
    const cursorKey = `${scope}:q${index}`;
    return scanCollection({
      scope,
      cursorKey,
      resumePath: options.resumeCursors?.[cursorKey],
      onCursor: (path) => {
        if (!counts.scanCursors) counts.scanCursors = {};
        if (path) counts.scanCursors[cursorKey] = path;
        else delete counts.scanCursors[cursorKey];
      },
      build,
      onDoc,
      seen,
      pageSize,
      maxPages,
      now,
      deadline,
      counts,
      pageBudget: budget,
    });
  };

  /**
   * Apply a patch helper, counting a write OR an intentional no-op. An empty
   * patch means another run already did the work; that is `skipped`, never a
   * silent pass over a collection we still need to mark as scanned.
   */
  const apply = async (
    doc: any,
    patch: Record<string, any>,
    counter: keyof AnonymisationCounts
  ): Promise<void> => {
    if (Object.keys(patch).length === 0) {
      counts.skipped += 1;
      return;
    }
    if (await commit(doc.ref, patch)) {
      (counts as any)[counter] += 1;
    }
  };

  /**
   * Orders and tickets carry arrays a concurrent writer appends to
   * (`support_tickets.timeline` via arrayUnion replies, order line items).
   * Writing a whole-array patch built from the scan snapshot would clobber
   * any append that landed after that read, so for these collections the
   * patch is REBUILT from a fresh read inside a transaction immediately
   * before the write (Firestore retries the closure on contention). Fakes /
   * shims without `runTransaction` fall back to a re-read via `ref.get()`
   * right before writing, which narrows (cannot fully close) the same race.
   */
  const applyFreshTransactional = async (
    doc: any,
    buildPatch: (fresh: any) => Record<string, any>,
    counter: keyof AnonymisationCounts
  ): Promise<void> => {
    const ref = doc?.ref;
    if (!ref) {
      counts.skipped += 1;
      return;
    }
    const runTransaction = (db as any)?.runTransaction;
    if (typeof runTransaction === "function") {
      let written = false;
      try {
        await runTransaction.call(db, async (tx: any) => {
          written = false;
          const snap = await tx.get(ref);
          const fresh = typeof snap?.data === "function" ? snap.data() : null;
          if (!isPlainObject(fresh)) return;
          const patch = buildPatch(fresh);
          if (Object.keys(patch).length === 0) return;
          tx.set(ref, patch, { merge: true });
          written = true;
        });
      } catch (err: any) {
        counts.failed += 1;
        console.warn(
          `[AccountDeletion] PII scrub failed for ${ref?.path || "(unknown)"}:`,
          err?.message || err
        );
        return;
      }
      if (written) (counts as any)[counter] += 1;
      else counts.skipped += 1;
      return;
    }
    let fresh = typeof doc.data === "function" ? doc.data() : null;
    try {
      if (typeof ref.get === "function") {
        const snap = await ref.get();
        const reread = typeof snap?.data === "function" ? snap.data() : null;
        if (reread != null) fresh = reread;
      }
    } catch {
      // Keep the scan snapshot; the write below surfaces any real failure.
    }
    let patch: Record<string, any>;
    try {
      patch = buildPatch(fresh);
    } catch {
      patch = buildPatch(typeof doc.data === "function" ? doc.data() : null);
    }
    await apply(doc, patch, counter);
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
      counts.failed += 1;
      // `failed` is the retry worker's counter; adding `remaining` here would
      // keep the ledger permanently incomplete after a successful retry.
      if (!counts.incompleteScopes.includes("evidence")) counts.incompleteScopes.push("evidence");
    } else {
      counts.completedScopes.push("evidence");
    }
  } catch (err: any) {
    counts.evidenceErased = false;
    counts.evidenceFailure = "unexpected";
    counts.failed += 1;
    if (!counts.incompleteScopes.includes("evidence")) counts.incompleteScopes.push("evidence");
    console.warn(`[AccountDeletion] evidence erasure crashed for ${uid}:`, err?.message || err);
  }

  // ---- orders (also `customerLines`, the address copies and the receipt) ----
  // A LATE order still needs the customer's name, phone and address: the KOT
  // retry, the 3PL drop contact and the rider handover all read them. Scrubbing
  // a live order strands fulfilment, so those rows are deferred and the scope
  // stays INCOMPLETE — the resweep worker erases them once the order closes.
  let ordersDeferred = 0;
  const deferredOrderRefs = new Set<string>();
  const orderQueries = [
    () => db.collection("orders").where("customerId", "==", uid),
    () => db.collection("orders").where("userId", "==", uid),
  ];
  // `markScopeIncomplete` dedupes by scope name, so an orders page-cap/deadline/
  // cursor error PLUS a live-order deferral both yield incompleteScopes: ['orders'].
  // Record non-deferral orders-scan incompleteness (or an orders write failure on
  // the final short page, which scanCollection marks complete) BEFORE the deferral
  // block marks the scope incomplete for the deferral itself.
  const failedBeforeOrdersScan = counts.failed;
  for (const build of orderQueries) {
    await scan("orders", build, async (doc) => {
      const data = typeof doc.data === "function" ? doc.data() : null;
      if (isLiveOrderForErasure(data)) {
        const key = (doc as any)?.ref?.path || (doc as any)?.id || "unknown";
        if (!deferredOrderRefs.has(key)) {
          deferredOrderRefs.add(key);
          ordersDeferred += 1;
        }
        return;
      }
      await applyFreshTransactional(doc, (fresh) => orderAnonymisationPatch(fresh, uid), "orders");
    });
  }
  const ordersScanFailed =
    counts.incompleteScopes.includes("orders") || counts.failed > failedBeforeOrdersScan;
  if (ordersDeferred > 0) {
    markScopeIncomplete(
      counts,
      "orders",
      `${ordersDeferred} order(s) still in fulfilment; PII kept until the order closes`
    );
  }

  // ---- delivery fee quotes (the customer's own home pin) ----
  await scan("quotes", () => db.collection("delivery_fee_quotes").where("uid", "==", uid), async (doc) => {
    const data = typeof doc.data === "function" ? doc.data() : null;
    await apply(doc, quoteAnonymisationPatch(data), "quotes");
  });

  // ---- support tickets (name/phone on the retained case, plus the timeline) ----
  await scan("tickets", () => db.collection("support_tickets").where("customerId", "==", uid), async (doc) => {
    await applyFreshTransactional(doc, (fresh) => ticketAnonymisationPatch(fresh, uid), "tickets");
  });

  // ---- chat threads (participant display names + DM title) and messages ----
  // One message scrub shared by BOTH discovery paths so they cannot drift.
  const scrubChatMessage = async (message: any): Promise<void> => {
    const data = typeof message.data === "function" ? message.data() : null;
    if (!data || data.senderId !== uid) return;
    const patch = chatMessageAnonymisationPatch(data, uid);
    if (Object.keys(patch).length === 0) {
      counts.skipped += 1;
      return;
    }
    if (await commit(message.ref, patch)) counts.messages += 1;
  };

  await scan("chats", () => db.collection("chats").where("participantIds", "array-contains", uid), async (thread) => {
    const threadData = typeof thread.data === "function" ? thread.data() : null;
    const threadPatch = chatThreadAnonymisationPatch(threadData, uid);
    if (Object.keys(threadPatch).length > 0) {
      if (await commit(thread.ref, threadPatch)) counts.chats += 1;
    }

    // Shared: N threads must not each get their own `maxPages`.
    await scan("chat_messages", () => thread.ref.collection("messages"), scrubChatMessage, true);
  });

  // A user removed from a thread (suspension/demotion `arrayRemove`, or a
  // support thread that names `support_team`) is no longer reachable through
  // `participantIds`, so their messages would never be visited by the scan
  // above. The author is still on every message: walk the `messages`
  // collection group by `senderId` instead. Requires the
  // (messages, senderId) COLLECTION_GROUP index in firestore.indexes.json.
  // Capability-guarded like recursiveDelete: shims/fakes without a collection
  // group keep the per-thread path, production always has it.
  if (typeof (db as any).collectionGroup === "function") {
    await scan(
      "chat_messages",
      () =>
        (db as any)
          .collectionGroup("messages")
          .where("senderId", "==", uid)
          .orderBy("senderId"),
      scrubChatMessage
      // Its OWN page budget: the thread scans above are shared across an
      // unbounded number of threads, and sharing with them could starve the
      // one scan that covers authors who left their threads.
    );
  }
  // No threads means no messages to scan; but a truncated THREAD scan leaves
  // unvisited threads whose messages were never covered — never claim success.
  // An early empty thread can already have pushed `chat_messages` into
  // `completedScopes`, so an incomplete `chats` scan must MOVE it out rather
  // than be ignored by the "neither list" guard.
  if (counts.incompleteScopes.includes("chats")) {
    counts.completedScopes = counts.completedScopes.filter((s) => s !== "chat_messages");
    markScopeIncomplete(counts, "chat_messages", "thread scan incomplete");
  } else if (
    !counts.completedScopes.includes("chat_messages") &&
    !counts.incompleteScopes.includes("chat_messages")
  ) {
    counts.completedScopes.push("chat_messages");
  }

  // ---- support feedback (F8): the comment is customer free text ----
  await scan("feedback", () => db.collection("support_feedback").where("customerId", "==", uid), async (doc) => {
    const data = typeof doc.data === "function" ? doc.data() : null;
    if (!isPlainObject(data) || data.piiAnonymisedAt != null) {
      counts.skipped += 1;
      return;
    }
    const patch: Record<string, any> = {
      piiAnonymisedAt: FieldValue.serverTimestamp(),
    };
    if (typeof data.comment === "string" && data.comment.length > 0) patch.comment = REDACTED_TEXT;
    if (await commit(doc.ref, patch)) counts.feedback += 1;
  });

  // ---- order ratings: the FREE TEXT comment is partner-visible ----
  const ratingQueries = [
    () => db.collection("order_ratings").where("uid", "==", uid),
    () => db.collection("order_ratings").where("customerId", "==", uid),
  ];
  for (const build of ratingQueries) {
    await scan("ratings", build, async (doc) => {
      const data = typeof doc.data === "function" ? doc.data() : null;
      await apply(doc, ratingAnonymisationPatch(data, uid), "ratings");
    });
  }

  // ---- coin ledger: actor/contact PII out, accounting figures in ----
  // F1 (W22-R5): the identity is Auth-derived (or its ledger copy); the
  // profile's client-writable phone/email never reaches this match.
  const identity = normaliseAuthIdentity(identifiers);
  const knownPhone = typeof identity.phone === "string" ? identity.phone : "";
  const knownEmail = typeof identity.email === "string" ? identity.email : "";
  // A CAPTURED identifier proves the identity read succeeded; a missing one
  // then means the account genuinely never had it (an email-only customer has
  // no phone, so no phone-keyed welcome-bonus row can exist for them). The
  // same is true when the Auth identity was authoritatively checked and found
  // empty (`identityChecked`). Only an UNKNOWN identity (neither identifiers
  // nor a checked marker) still fails closed. Treating "no phone" as a
  // permanent gap made `complete` unreachable for every email-only account
  // and kept its ledger identifiers forever.
  const identityCaptured = !!(knownPhone || knownEmail) || identityChecked;
  if (identifiersProvided && !knownPhone && !identityCaptured && !resumeCompletedErasure) {
    // A phone-only legacy row (welcome bonus) cannot be found without the
    // phone. Report the gap instead of certifying a partial erasure.
    markScopeIncomplete(counts, "coin_transactions", "no phone identifier");
  }
  const coinQueries = [
    () => db.collection("coin_transactions").where("customerId", "==", uid),
    () => db.collection("coin_transactions").where("actorUid", "==", uid),
  ];
  for (const phoneVariant of identityPhoneVariants(knownPhone)) {
    coinQueries.push(() => db.collection("coin_transactions").where("phone", "==", phoneVariant));
  }
  for (const build of coinQueries) {
    await scan("coin_transactions", build, async (doc) => {
      const data = typeof doc.data === "function" ? doc.data() : null;
      await apply(doc, coinTransactionAnonymisationPatch(data, uid), "coinTransactions");
    });
  }

  // ---- admin audit log: actor/target PII out, the EVENT stays ----
  if (identifiersProvided && !knownEmail && !identityCaptured && !resumeCompletedErasure) {
    markScopeIncomplete(counts, "admin_audit_logs", "no actor email identifier");
  }
  const auditQueries = [
    () => db.collection("admin_audit_logs").where("actorUid", "==", uid),
    () => db.collection("admin_audit_logs").where("targetId", "==", uid),
  ];
  for (const emailVariant of identityEmailVariants(knownEmail)) {
    auditQueries.push(() => db.collection("admin_audit_logs").where("actorEmail", "==", emailVariant));
  }
  for (const build of auditQueries) {
    await scan("admin_audit_logs", build, async (doc) => {
      const data = typeof doc.data === "function" ? doc.data() : null;
      await apply(doc, auditLogAnonymisationPatch(data, uid, identity), "auditLogs");
    });
  }

  // Deferral-only signal for the reconciliation sweep: at least one live order
  // was held back, `orders` is the ONLY incomplete scope, nothing failed, and
  // neither orders query itself was cut short (cursor/page-cap/deadline/write).
  counts.deferredLiveOrders = ordersDeferred;
  counts.liveOrderDeferral =
    ordersDeferred > 0 &&
    !ordersScanFailed &&
    counts.failed === 0 &&
    counts.incompleteScopes.length === 1 &&
    counts.incompleteScopes[0] === "orders";

  return counts;
}

/**
 * Runs the scrub, writes the per-uid ledger and the audit row, and returns the
 * counts. Never throws: a cleanup trigger must report, not crash, because the
 * Auth user is already gone by the time this runs.
 */
export async function anonymiseAndAuditDeletedUser(
  uid: string,
  options: AnonymisationOptions = {}
): Promise<AnonymisationCounts> {
  let counts = freshCounts();
  // Resume cursors live on this admin-only ledger. A row already marked
  // `complete: true` must NOT seed a resume (stale cursors of a proven erasure).
  let resumeCursors: Record<string, string> = {};
  try {
    const ledgerSnap: any = await db.collection(ANONYMISATION_LEDGER).doc(uid).get();
    const row = ledgerSnap?.exists && typeof ledgerSnap.data === "function" ? ledgerSnap.data() : null;
    const stored = row && row.complete !== true ? row.scanCursors : null;
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
        if (typeof key === "string" && typeof value === "string" && value.trim() && value.length <= 1500) {
          resumeCursors[key] = value;
        }
      }
    }
  } catch {
    // Unreadable ledger: start from the head rather than guess a cursor.
    resumeCursors = {};
  }
  try {
    counts = await anonymiseDeletedUserPii(uid, {
      ...options,
      resumeCursors: options.resumeCursors ?? resumeCursors,
    });
  } catch (err: any) {
    counts.failed += 1;
    markScopeIncomplete(counts, "orders", "anonymisation crashed");
    console.warn(`[AccountDeletion] anonymisation crashed for ${uid}:`, err?.message || err);
  }

  // A crashed scrub cannot claim success: every collection must have been
  // scanned to exhaustion AND the Storage proof must exist.
  const complete =
    counts.failed === 0 &&
    counts.remaining === 0 &&
    counts.incompleteScopes.length === 0 &&
    ERASURE_SCOPES.every((scope) => counts.completedScopes.includes(scope));

  try {
    await db
      .collection(ANONYMISATION_LEDGER)
      .doc(uid)
      .set(
        {
          uid,
          completedAt: complete ? FieldValue.serverTimestamp() : null,
          lastRunAt: FieldValue.serverTimestamp(),
          complete,
          // Retryable marker: a run that could not prove the Storage erasure
          // says so explicitly, so an operator (or a worker) can query
          // `evidenceRetryPending == true` instead of trusting `complete`.
          evidenceRetryPending: !counts.evidenceErased,
          ...(counts.evidenceErased
            ? {
                evidenceRetryExhausted: false,
                // The evidence worker's config-fault block is over once
                // Storage answered; a stale cooldown would hide a new fault.
                evidenceConfigBlocked: false,
                evidenceRetryNextAtMs: 0,
                evidenceConfigSnapshotId: FieldValue.delete(),
              }
            : {}),
          // The captured copies are only needed while coverage is unproven.
          ...(complete
            ? {
                identifiers: FieldValue.delete(),
                identifiersCapturedAt: FieldValue.delete(),
                identityChecked: FieldValue.delete(),
              }
            : {}),
          // `...counts` also persists deferredLiveOrders and liveOrderDeferral
          // alongside incompleteScopes/remaining, overwriting any stale value
          // from an earlier deferred run on every subsequent ledger write.
          ...counts,
          // Cleared when every query exhausted (or a proven erasure); written
          // with the same final ledger write so the next run resumes exactly
          // where this one stopped.
          ...(counts.scanCursors && Object.keys(counts.scanCursors).length > 0
            ? {
                scanCursors: counts.scanCursors,
                scanCursorsAt: FieldValue.serverTimestamp(),
              }
            : {
                scanCursors: FieldValue.delete(),
                scanCursorsAt: FieldValue.delete(),
              }),
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(`[AccountDeletion] ledger write failed for ${uid}:`, err?.message || err);
  }

  // The receipt keeps targetId for the audit trail; the scrub EXCLUDES this
  // action on later runs, so an erasure can never erase its own audit row.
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
