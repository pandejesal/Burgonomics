import * as crypto from "crypto";
import { db } from "../../core/firebase";
import { captureErrorSnapshot, serviceError } from "../../core/errors";
import { isValidSingleSegmentDocId } from "../../core/docIds";
import { resolveOrderBranchId } from "../../core/middleware";
import { autoRefund } from "../payments/razorpay.service";
import { unboundEvidenceUrlIndices } from "./evidenceUrls";
import {
  clearPendingCustomerEscalationNotice,
  clearPendingCustomerReplyAlert,
  clearPendingEscalationAlert,
  clearPendingResolutionNotice,
  ticketTierRank,
} from "./ticketReminder.scheduler";
import {
  dispatchTicketEscalationAlert,
  escalationLevelForTier,
} from "./notificationDispatcher";
import {
  notifySupportEscalation,
  notifySupportReply,
  notifySupportResolution,
} from "./supportNotifications";
import { FieldValue } from "firebase-admin/firestore";

/**
 * B5-S1 server-side transition guard. Routes carry requireRole(...), and the
 * locked firestore.rules block ALL client updates to support_tickets — but a
 * miswired route must still deny inside the function (B3-S1 claimsManager
 * pattern). Callers pass the verified req.user as `caller`; when present its
 * role MUST be staff. Omitted caller = legacy route path (still guarded by
 * route requireRole + rules); the handoff carries the one-line route change
 * to pass req.user through.
 */
export type TicketCaller = { uid?: string; role?: string; branchIds?: string[] } | null | undefined;
const STAFF_ROLES = new Set([
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
]);

function assertStaff(caller: TicketCaller, action: string): void {
  if (!caller) return; // route-level requireRole + rules remain the backstop
  if (!caller.role || !STAFF_ROLES.has(caller.role)) {
    throw serviceError("TICKET_FORBIDDEN", `Forbidden: role ${caller.role || "none"} cannot ${action}`, 403);
  }
}

/**
 * H1 — Firestore treats `/` in `.doc(id)` as a path separator (`a/b` throws,
 * `a/b/c` addresses a nested doc; `..` is reserved). Ticket/order/reference
 * IDs arrive from request bodies and must be a SINGLE document segment before
 * any `.doc()` call; otherwise a crafted id becomes a 500/path-traversal
 * instead of the documented 400 refusal.
 */
export function isValidTicketDocumentId(value: unknown): value is string {
  // H1: single-segment ids only, before any `.doc()` path is built. Colon and
  // other legal single-segment punctuation are intentionally accepted to match
  // persisted ticket ids (the route schemas use the same predicate).
  return isValidSingleSegmentDocId(value);
}

function assertTicketDocumentId(value: unknown, label: string): string {
  if (!isValidTicketDocumentId(value)) {
    throw serviceError(
      "TICKET_INVALID_INPUT",
      `Ticket ${label} is not a valid single document id`,
      400
    );
  }
  return value;
}

// RBAC scope classes (references/rbac.md L29-L34; NO new roles invented):
// brand_owner/developer are brand-global; support is "Global Tickets";
// branch_owner/branch_staff/regional_manager act on ASSIGNED branches and
// must prove it. Any future STAFF_ROLES member defaults to scoped (fail-closed).
const GLOBAL_TICKET_ROLES = new Set(["brand_owner", "developer", "support"]);

/**
 * Fail-closed branch scoping for STAFF ticket actions (Loop 7 hardening).
 * The four previous inline checks gated the deny on `branchIds.length > 0`,
 * so a branch-scoped staff claim with a MISSING or EMPTY branchIds list
 * skipped the check entirely and could act on any branch's ticket -
 * including resolveTicket's refund paths. Mirrors assertOrderBranchAccess
 * (core/middleware.ts): a scoped role MUST hold the ticket's branch.
 *
 * Runs AFTER assertStaff and BEFORE any side effect (refunds, snapshots,
 * status writes). Rules:
 * - caller absent or bound with no uid -> 403 (unauthenticated identity;
 *   module callers without an HTTP caller must now pass a caller too).
 * - global roles (brand_owner/developer/support) -> allowed.
 * - every other STAFF role: branchIds must CONTAIN ticket.branchId;
 *   missing/empty/mismatched -> 403.
 * - a ticket WITHOUT branchId is corrupt or legacy: FAILS CLOSED for scoped
 *   roles (cannot scope an unspecifiable doc; Admin SDK writes never pass
 *   through client rules, and requireRole confirms role only). Global roles
 *   bypass branch PROOF only - same-rule corrupt-doc denials are pinned in
 *   tests/tickets.branch-scope.test.ts.
 */
export function assertTicketBranchAccess(
  caller: TicketCaller,
  ticketBranchId: string | undefined,
  action: string
): void {
  if (!caller || !caller.uid) {
    throw serviceError("TICKET_FORBIDDEN", `Forbidden: caller is required (unauthenticated) to ${action}`, 403);
  }
  const role = caller.role;
  // Non-staff callers are owned by assertStaff (resolve/escalate/resolveNote)
  // or the customer-ownership path (addTicketMessage) - helper is inert.
  if (!role || !STAFF_ROLES.has(role)) return;
  if (GLOBAL_TICKET_ROLES.has(role)) return;
  // NO branchless-doc allowance: createTicketSchema proves branchId and the
  // rules require it on new tickets, so any ticket WITHOUT a branch is either
  // corrupt or legacy - and legacy docs still carry refund paths. A scoped
  // role cannot scope an unspecifiable document: fail closed here too.
  if (!ticketBranchId) {
    throw serviceError(
      "TICKET_FORBIDDEN",
      "Forbidden: ticket has no resolvable branch; cannot scope this action",
      403
    );
  }
  const held = Array.isArray(caller.branchIds) ? caller.branchIds : [];
  if (!held.includes(ticketBranchId)) {
    throw serviceError(
      "TICKET_FORBIDDEN",
      "Forbidden: ticket is outside your assigned branches",
      403
    );
  }
}

/**
 * Refund release is brand-global (brand_owner/developer/support — the
 * GLOBAL_TICKET_ROLES above), even though branch-scoped staff may resolve
 * tickets on their own branch. A branch_staff/branch_owner/regional_manager
 * caller on /tickets/resolve must therefore be refused BEFORE any gateway
 * refund for full_refund/partial_refund, while non-money actions
 * (explanation, discount_coupon; loyalty_credit is retired separately)
 * remain available to branch roles. Branch-access checks run first so an
 * out-of-branch caller still gets the branch-scope refusal.
 */
function assertTicketRefundReleaseAccess(caller: TicketCaller, action: string): void {
  if (action !== "full_refund" && action !== "partial_refund") return;
  if (!caller?.role || !GLOBAL_TICKET_ROLES.has(caller.role)) {
    throw serviceError(
      "TICKET_FORBIDDEN",
      `Forbidden: role ${caller?.role || "none"} cannot release a ticket refund (release roles: brand_owner, developer, support)`,
      403
    );
  }
}

/** Does a support-notification outcome prove the customer can see the notice? */
function supportNoticeOutcomeHandled(outcome: any): boolean {
  const result = outcome?.result ?? outcome;
  if (!result || typeof result !== "object") return false;
  if (result.outcome === "sent" || result.outcome === "suppressed") return true;
  return result.outcome === "failed" && result.detail === "inbox_only_no_device";
}

/**
 * P1-A — the ORDER a ticket names is a MONEY TARGET, not a label.
 *
 * Before this, `createTicket` stamped whatever `orderId` the caller sent and
 * `resolveTicket` refunded it: a customer could name a stranger's order, a
 * branch staffer could resolve it, and `autoRefund` — called with no caller —
 * returned someone else's money. Ownership must be proven at BOTH ends:
 *
 *  - CREATION: the order must exist, sit on the ticket's branch, and (for a
 *    customer caller) belong to the verified caller. Staff-raised tickets
 *    (partner `RaiseTicketModal`) send no orderId at all, so they are
 *    unaffected; a staffer attaching an order must still be on that branch.
 *  - RESOLUTION: the linked order is re-checked against the TRANSACTION-FRESH
 *    ticket's customer and branch before any money moves, and the verified
 *    staff caller is handed to `autoRefund` so its own branch guard runs.
 *
 * Both refusals are typed and OPAQUE. A foreign order, a non-existent order and
 * a branch mismatch share ONE code/message/status at creation, so the endpoint
 * is not an existence oracle for order ids.
 */
export const TICKET_ORDER_REFUSAL_MESSAGE =
  "That order cannot be attached to this ticket. Check the order and outlet, or raise the ticket without an order.";

function ticketOrderRefusal(): Error & { code: string; statusCode: number } {
  return serviceError("TICKET_ORDER_NOT_YOURS", TICKET_ORDER_REFUSAL_MESSAGE, 403);
}

/** Order owner as stored by both writers (`customerId`, legacy `userId`). */
function orderCustomerId(order: Record<string, any>): string | null {
  const candidate =
    typeof order?.customerId === "string" && order.customerId
      ? order.customerId
      : typeof order?.userId === "string" && order.userId
        ? order.userId
        : null;
  return candidate;
}

/**
 * Creation-time proof. Runs BEFORE the ticket write so a refused ticket leaves
 * no document (and no orderId a later resolver could act on).
 */
async function assertCreateOrderBinding(params: {
  orderId: string;
  branchId: string;
  customerId: string;
  caller: TicketCaller;
}): Promise<void> {
  const { orderId, branchId, customerId, caller } = params;
  assertTicketDocumentId(orderId, "orderId");
  const snap = await db.collection("orders").doc(orderId).get();
  // Missing order and foreign order answer IDENTICALLY (no existence oracle).
  if (!snap.exists) throw ticketOrderRefusal();
  const order = (snap.data() || {}) as Record<string, any>;

  const orderBranch = await resolveOrderBranchId(order);
  if (!orderBranch || orderBranch !== branchId) throw ticketOrderRefusal();

  const role = caller?.role;
  if (role && STAFF_ROLES.has(role)) {
    // The order sits on the ticket's branch (proven above); scoped staff must
    // hold that branch too. Global ticket roles stay branch-proof-exempt.
    assertTicketBranchAccess(caller, orderBranch, "attach orders to tickets");
    return;
  }
  // Customer caller: the order must be THEIRS. `customerId` is already bound
  // to caller.uid by the caller (see createTicket), so this is the identity
  // the ticket is raised under.
  const owner = orderCustomerId(order);
  if (!owner || owner !== customerId) throw ticketOrderRefusal();
}

/**
 * Resolution-time re-proof, against the transaction-fresh ticket. Refuses only
 * on a PROVABLE mismatch (both sides carry a value and they disagree): legacy
 * orders/docs that never carried an owner or branch stay resolvable, which is
 * the pre-existing behaviour for them.
 */
async function assertTicketOrderStillMatches(
  ticket: Record<string, any>
): Promise<{ order: Record<string, any>; orderBranchId: string | null } | null> {
  const orderId = typeof ticket.orderId === "string" ? ticket.orderId : "";
  if (!orderId) return null;
  assertTicketDocumentId(orderId, "linked orderId");
  const snap = await db.collection("orders").doc(orderId).get();
  if (!snap.exists) {
    throw serviceError(
      "TICKET_NOT_FOUND",
      `Cannot refund: linked order ${orderId} not found.`,
      404
    );
  }
  const order = (snap.data() || {}) as Record<string, any>;
  const ticketCustomer = typeof ticket.customerId === "string" ? ticket.customerId : "";
  const owner = orderCustomerId(order);
  const orderBranchId = await resolveOrderBranchId(order);
  const ticketBranch = typeof ticket.branchId === "string" ? ticket.branchId : "";

  const customerMismatch = !!ticketCustomer && !!owner && ticketCustomer !== owner;
  const branchMismatch = !!ticketBranch && !!orderBranchId && ticketBranch !== orderBranchId;
  if (customerMismatch || branchMismatch) {
    throw serviceError(
      "TICKET_ORDER_MISMATCH",
      `Refund refused: the linked order ${orderId} does not belong to this ticket's customer/branch — verify ownership manually before any money moves.`,
      409
    );
  }
  return { order, orderBranchId };
}

// Spam/abuse backstops (M14 follow-up; rules bind customerId==uid, routes
// throttle per-IP — this is the per-customer server-side ceiling).
const TICKET_CREATE_WINDOW_MS = 10 * 60 * 1000;
const TICKET_CREATE_MAX_PER_WINDOW = 3;
const TICKET_MAX_OPEN_PER_CUSTOMER = 10;
/**
 * Server-only persistent burst counter collection. Written via Admin SDK inside
 * the ticket-creation transaction; firestore.rules has NO match block for this
 * collection, so Firestore's default-deny blocks every client read/write and no
 * rules change is required.
 */
const TICKET_RATE_LIMIT_COLLECTION = "support_ticket_rate_limits";

function ticketBurstLimitError(customerId: string, recent: number): Error {
  return serviceError(
    "TICKET_RATE_LIMITED",
    `Ticket spam guard: customer ${customerId} created ${recent} tickets in 10m`,
    429
  );
}

function timestampMillis(value: any): number | null {
  if (value == null) return null;
  if (typeof value?.toMillis === "function") {
    const ms = value.toMillis();
    return typeof ms === "number" ? ms : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

async function assertTicketSpamGuards(customerId: string): Promise<void> {
  try {
    const col = db.collection("support_tickets") as any;
    if (typeof col.where !== "function") return; // non-Firestore harness
    // ORDER BY createdAt DESC before the limit: without it Firestore returns
    // an ARBITRARY 25 docs (default order is document id), so a customer
    // with a long history could have every RECENT ticket fall outside the
    // sample and sail past the 3-per-10m ceiling entirely.
    const snap = await col
      .where("customerId", "==", customerId)
      .orderBy("createdAt", "desc")
      .limit(25)
      .get();
    const docs = snap?.docs || [];
    const now = Date.now();
    let recent = 0;
    let open = 0;
    for (const d of docs) {
      const t = typeof d.data === "function" ? d.data() : {};
      const createdMs = timestampMillis(t.createdAt);
      if (createdMs != null && now - createdMs < TICKET_CREATE_WINDOW_MS) recent++;
      if (t.status === "open" || t.status === "in_progress" || t.status === "escalated") open++;
    }
    if (recent >= TICKET_CREATE_MAX_PER_WINDOW) {
      throw ticketBurstLimitError(customerId, recent);
    }
    if (open >= TICKET_MAX_OPEN_PER_CUSTOMER) {
      throw serviceError(
        "TICKET_TOO_MANY_OPEN",
        `Ticket spam guard: customer ${customerId} holds ${open} open tickets`,
        429
      );
    }
  } catch (err: any) {
    if (err?.code === "TICKET_RATE_LIMITED" || err?.code === "TICKET_TOO_MANY_OPEN") throw err;
    // Guard telemetry failed (Firestore blip): warn and proceed — the guard
    // is abuse mitigation, and failing ticket intake closed here would drop
    // genuine distress tickets on an infra wobble.
    console.warn("[Tickets] Spam-guard query failed (proceeding):", err?.message || err);
  }
}

export type TicketCategory =
  | "wrong_item"
  | "late_delivery"
  | "food_quality"
  | "payment_issue"
  | "app_bug"
  | "general_inquiry";

export type TicketPriority = "low" | "medium" | "high" | "urgent";
export type TicketStatus = "open" | "in_progress" | "escalated" | "resolved" | "closed";
export type TicketTier = "branch" | "brand_support" | "developer_team";

export interface TicketTimelineEvent {
  /** Stable id of the persisted event; also the push dedupe key. */
  id?: string;
  action: string;
  /**
   * Author identity. Absent on the text-free marker an INTERNAL note leaves on
   * the customer-readable parent ticket: the author lives only in the
   * staff-only `staff_notes/{id}` document.
   */
  actorId?: string;
  actorName?: string;
  actorRole: string;
  message?: string;
  /**
   * Who may see this event. "internal" is staff-only: the customer reader
   * (ticketReads.timelineMessages) drops it and it never push-notifies.
   * Absent on legacy events = "customer".
   */
  visibility?: "customer" | "internal";
  timestamp: string;
}

export interface CreateTicketInput {
  customerId: string;
  customerName: string;
  customerPhone?: string;
  orderId?: string;
  branchId: string;
  category: TicketCategory;
  priority?: TicketPriority;
  subject: string;
  description: string;
  attachments?: string[];
  diagnostics?: {
    razorpayPaymentId?: string;
    porterOrderId?: string;
    petpoojaOrderId?: string;
    errorStack?: string;
    clientAppVersion?: string;
    deviceInfo?: string;
  };
  /**
   * Optional client retry key. Same key from the same caller -> the SAME
   * support_tickets document (a timeout retry cannot create a second ticket).
   * Absent = legacy random-id behaviour.
   */
  idempotencyKey?: string;
}

export interface ResolveTicketInput {
  ticketId: string;
  resolvedBy: string;
  resolvedByName?: string;
  action: "full_refund" | "partial_refund" | "discount_coupon" | "loyalty_credit" | "explanation";
  amount?: number;
  couponCode?: string;
  notes: string;
  /** Verified caller (req.user). Binds identity + asserts staff in-function. */
  caller?: TicketCaller;
}

export interface EscalateTicketInput {
  ticketId: string;
  targetTier: "brand_support" | "developer_team";
  reason: string;
  escalatedBy: string;
  escalatedByName?: string;
  /** Verified caller (req.user). Binds identity + asserts staff in-function. */
  caller?: TicketCaller;
}

export interface ResolveNoteInput {
  ticketId: string;
  resolution: string;
  /** Verified caller (req.user). Binds identity + asserts staff in-function. */
  caller?: TicketCaller;
}

/**
 * Records a non-money resolution note and flips the ticket to resolved.
 * Staff-only, branch-scoped, timeline-appended server-side — the client
 * direct-write path it replaces skipped all three (and let any authed
 * caller rewrite any ticket's status/resolution).
 */
export async function resolveTicketNote(input: ResolveNoteInput) {
  assertStaff(input.caller, "resolve tickets");
  assertTicketDocumentId(input.ticketId, "resolveNote ticketId");
  const actorId = input.caller?.uid || "staff";
  const actorName = "Staff";
  const ticketRef = db.collection("support_tickets").doc(input.ticketId);
  const ticketSnap = await ticketRef.get();
  if (!ticketSnap.exists) {
    throw serviceError("TICKET_NOT_FOUND", `Ticket ${input.ticketId} not found`, 404);
  }
  const ticket = ticketSnap.data()!;
  if (ticket.status === "resolved" || ticket.status === "closed") {
    throw serviceError("TICKET_NOT_PENDING", "Ticket is already resolved.", 409);
  }
  // Loop 7 hardening (fail-closed): scoped staff MUST prove the ticket's
  // branch. Missing/empty/mismatched branchIds -> 403 BEFORE side effects.
  assertTicketBranchAccess(input.caller, ticket.branchId, "resolve tickets");
  // Same resolution lease as the money path: without it two concurrent notes
  // both pass the snapshot guard and the later write overwrites the earlier
  // note/timeline identity (audit trail corruption).
  const { claimToken, ticket: liveTicket } = await claimTicketResolution(
    ticketRef,
    actorId,
    "TICKET_NOT_PENDING"
  );
  const transitionId = `res_${input.ticketId}_${claimToken.claimedAt}`;
  const customerId =
    typeof liveTicket.customerId === "string" && liveTicket.customerId
      ? liveTicket.customerId
      : typeof ticket.customerId === "string"
        ? ticket.customerId
        : "";
  let committed = false;
  try {
    // A durable pending-refund marker is money memory: a settled-but-
    // uncommitted (or uncertain) refund. Closing here as a plain note used
    // to DELETE the marker and record a money-free resolution over it,
    // erasing the only ticket-side receipt. Refuse beside it — the refund
    // path must replay/commit the marker first.
    const pending = pendingResolutionOf(liveTicket);
    if (pending) throw pendingRefundConflictError(input.ticketId, pending);
    const resolution = String(input.resolution || "").trim().slice(0, 2000) || "Resolved by staff.";
    const event: TicketTimelineEvent = {
      action: "resolved_note",
      actorId,
      actorName,
      actorRole: "staff",
      message: resolution,
      timestamp: new Date().toISOString(),
    };
    await commitResolvedTicket(ticketRef, claimToken, {
      status: "resolved",
      resolution,
      resolutionClaim: FieldValue.delete(),
      // No pendingResolution delete here: the guard above refused beside a
      // marker, and this path must never erase refund memory.
      timeline: FieldValue.arrayUnion(event),
      // Durable retry marker for the post-commit customer notice. Stamped in
      // the SAME commit as the close; cleared only once the publisher proves
      // delivery (or the ledger already proves it). A retried API call 409s
      // on the terminal guard, so the scheduler is the only retry path.
      ...(customerId
        ? {
            pendingResolutionNoticeId: transitionId,
            pendingResolutionNoticeRefunded: false,
            pendingResolutionNoticeOpen: true,
          }
        : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    committed = true;
  } finally {
    if (!committed) await releaseResolutionClaim(ticketRef, claimToken);
  }

  // A non-money close is still a CLOSE the customer must hear about: the
  // partner UI reaches this path via /tickets/resolveNote, so without this the
  // majority of resolutions went silent. Same `supportReplies` publisher and
  // the same stable transition id shape as the money path — one resolution per
  // ticket, one push, whichever path closed it (the terminal-status guard plus
  // the dispatch ledger make a second send unreachable). Copy is generic: the
  // staff note is never rendered, and no refund is claimed because no money
  // moved. Dispatched after the commit; never inside the transaction.
  let noticeOutcome: any = null;
  try {
    noticeOutcome = await notifySupportResolution({
      ticketId: input.ticketId,
      customerId,
      refunded: false,
      transitionId,
    });
  } catch (err: any) {
    console.warn(
      `[Tickets] resolution notice failed after note close for ${input.ticketId}:`,
      err?.message || err
    );
  }
  if (customerId && supportNoticeOutcomeHandled(noticeOutcome)) {
    try {
      await clearPendingResolutionNotice(ticketRef, transitionId);
    } catch (err: any) {
      console.warn(
        `[Tickets] failed to clear pending resolution notice for ${input.ticketId}:`,
        err?.message || err
      );
    }
  }

  return { success: true, ticketId: input.ticketId };
}

/**
 * Generates human-friendly ticket numbers like TICK-2026-8942.
 *
 * The year is the IST year, not the runtime's: Cloud Run runs UTC, so a ticket
 * created between 00:00 and 05:30 IST on 1 January was stamped with the
 * PREVIOUS year. Uniqueness comes from the random suffix; the year is display.
 */
function generateTicketNumber(): string {
  const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const year = ist.getUTCFullYear();
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `TICK-${year}-${rand}`;
}

/**
 * IDEMPOTENCY (retry-safe customer writes).
 *
 * Every customer-write route used to mint its document id from the clock
 * (`tkt_${Date.now()}_${random}`, `fb_${Date.now()}_${random}`) and `addTicketMessage`
 * from `crypto.randomUUID()`. A request that COMMITTED but whose response was
 * lost (client timeout, dropped connection, app killed mid-await) looked
 * identical to one that never arrived, so the user's retry created a second
 * ticket / reply / feedback row and (for replies) paged again.
 *
 * The client now sends an optional `idempotencyKey` per submission intent and
 * reuses it across retries. When a key is present the document id is DERIVED:
 *
 *     id = `${prefix}_${uid}_${sha256(`${uid}:${key}`).slice(0, 24)}`
 *
 * Properties this buys us:
 * - the uid is inside the hash AND in the id, so the same key sent by two users
 *   can never converge on one document (no cross-account data leak / denial);
 * - the id is stable across instances and retries without a ledger collection
 *   (no extra read on the hot path, no stale-key table to clean up);
 * - the write becomes a `exists ? read : create` transaction, so concurrent
 *   duplicates converge on one document instead of one winner + orphans.
 *
 * Absent key = legacy behaviour exactly as before (random id, plain set).
 */
export const IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;

/**
 * Trim + shape-check a caller-supplied idempotency key. `null` means "no key"
 * (legacy path). Anything present but malformed is a typed 400 — never silently
 * dropped, because dropping it would silently disable retry protection.
 */
export function normalizeIdempotencyKey(raw: unknown, scope: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw serviceError("IDEMPOTENCY_KEY_INVALID", `${scope}: idempotencyKey must be a string`, 400);
  }
  const key = raw.trim();
  if (
    key.length < IDEMPOTENCY_KEY_MIN_LENGTH ||
    key.length > IDEMPOTENCY_KEY_MAX_LENGTH ||
    !IDEMPOTENCY_KEY_PATTERN.test(key)
  ) {
    throw serviceError(
      "IDEMPOTENCY_KEY_INVALID",
      `${scope}: idempotencyKey must be ${IDEMPOTENCY_KEY_MIN_LENGTH}-${IDEMPOTENCY_KEY_MAX_LENGTH} URL-safe characters`,
      400
    );
  }
  return key;
}

/**
 * Deterministic document id for a keyed write. `prefix` keeps the existing id
 * families (`tkt_…`, `fb_…`, `msg_…`) so operators and tests that filter by
 * prefix keep working; the trailing digest is what makes a retry converge.
 */
export function deriveIdempotentDocId(
  prefix: "tkt" | "fb" | "msg",
  uid: string,
  key: string
): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${uid}:${key}`)
    .digest("hex")
    .slice(0, 24);
  return `${prefix}_${uid}_${digest}`;
}

/**
 * Creates a support ticket with auto-assignment to the branch.
 *
 * B5-S1 honesty + abuse rules:
 * - customerId is server-bound to caller.uid when a verified caller is
 *   present (kills victim-id stamping); subject/description are length-capped.
 * - Priority: ONLY a staff creator's explicit priority is honored (an "urgent"
 *   from staff is never downgraded to "high"; staff category default applies
 *   only when staff left priority unspecified). Non-staff (customer) creators
 *   are ALWAYS pinned to "medium": a customer self-asserting "urgent" must not
 *   trigger the born-urgent branch topic page (`branch_<branchId>_tickets`).
 * - Per-customer spam guards (burst + open-cap) run before the write.
 */
export async function createTicket(input: CreateTicketInput & { caller?: TicketCaller }) {
  const customerId = input.caller?.uid || input.customerId;
  if (!customerId) {
    throw serviceError("TICKET_INVALID_INPUT", "Ticket create: missing customerId", 400);
  }
  const creatorRole = typeof input.caller?.role === "string" ? input.caller.role : undefined;
  const isStaffCreator = !!creatorRole && STAFF_ROLES.has(creatorRole);
  // Resolved BEFORE the idempotency comparison and the stored write so a retry
  // of a customer request with `priority: "urgent"` compares against the SAME
  // coerced "medium" that was stored on the first attempt (no false 409).
  let priority: TicketPriority = "medium";
  if (isStaffCreator) {
    priority = input.priority || "medium";
    if (!input.priority && (input.category === "payment_issue" || input.category === "wrong_item")) {
      priority = "high";
    }
  }

  const subject = String(input.subject || "").trim();
  const description = String(input.description || "").trim();
  if (subject.length < 4 || subject.length > 120 || description.length < 1 || description.length > 2000) {
    throw serviceError("TICKET_INVALID_INPUT", "Ticket create: subject/description length invalid", 400);
  }

  // Evidence binding (defence in depth): the HTTP route rejects this first with
  // a 400 via requireCallerBoundEvidence, but every path into this writer must
  // refuse an attachment that points at another project or another customer's
  // folder. An accepted foreign URL turns the partner console into an open
  // image oracle controlled by the customer. Indices only, never the URLs: a
  // download URL carries a token and is a bearer credential.
  const unboundAttachments = unboundEvidenceUrlIndices(input.attachments, customerId);
  if (unboundAttachments.length > 0) {
    throw serviceError(
      "TICKET_INVALID_INPUT",
      `Ticket create: attachment(s) at index ${unboundAttachments.join(", ")} are not an https URL into support-evidence/${customerId}/ in this project's bucket`,
      400
    );
  }

  // IDEMPOTENCY (retry safety). Normalized here so a malformed key is a 400
  // before any read/write, and the REPLAY short-circuit runs BEFORE the staff,
  // order-binding and spam guards below: those exist to gate NEW load, and a
  // replay creates none. Re-running them could also refuse a retry for the
  // very ticket it is retrying — the spam window would count the doc this key
  // already wrote. The deterministic id binds the caller's uid into the hash,
  // so another user's identical key can never resolve to this document.
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey, "Ticket create");
  const ticketId = idempotencyKey
    ? deriveIdempotentDocId("tkt", customerId, idempotencyKey)
    : `tkt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  assertTicketDocumentId(ticketId, "ticketId");
  const ticketRef = db.collection("support_tickets").doc(ticketId);
  if (idempotencyKey) {
    const existing = await ticketRef.get();
    if (existing.exists) {
      // A retry whose first attempt committed: answer with the SAME ticket.
      // No second write, no second creation trigger, no second push.
      // A REUSED key with different content must not be answered as success:
      // the ticket the caller believes it raised would never have existed.
      const stored = (existing.data() || {}) as Record<string, any>;
      const requestedOrderId =
        typeof input.orderId === "string" && input.orderId.trim() ? input.orderId.trim() : null;
      // An EDITED draft must not replay the first ticket as success: the client
      // key is minted per draft and the old comparison ignored description,
      // priority and attachments, so editing them and retrying returned the
      // original ticket and the edit silently vanished.
      const samePayload =
        String(stored.subject ?? "") === subject &&
        String(stored.description ?? "") === String(input.description ?? "") &&
        String(stored.category ?? "") === String(input.category) &&
        String(stored.priority ?? "") === String(priority) &&
        String(stored.branchId ?? "") === String(input.branchId) &&
        (stored.orderId ?? null) === requestedOrderId;
      if (!samePayload) {
        throw serviceError(
          "IDEMPOTENCY_CONFLICT",
          "That idempotency key was already used to raise a different ticket.",
          409
        );
      }
      return { ...(existing.data() as Record<string, any>), idempotentReplay: true };
    }
  }

  // STAFF-RAISED TICKETS: the body branch is a write target, not a label. The
  // registry-scoped route caller must hold it; customers keep their existing
  // identity/own-order binding below. The guard is inert for global ticket
  // roles (brand_owner/developer/support) and for callers with no staff role.
  // Kept AFTER input/evidence validation so malformed requests keep their 400,
  // and BEFORE the write/order binding so a refusal leaves no ticket behind.
  if (isStaffCreator) {
    assertTicketBranchAccess(input.caller, input.branchId, "create tickets");
  }

  // P1-A: an attached order is a refund target. Prove ownership BEFORE the
  // spam guard and the write, so a refused ticket leaves no document behind
  // (and no orderId a later resolver could act on).
  const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
  if (orderId) {
    await assertCreateOrderBinding({
      orderId,
      branchId: input.branchId,
      customerId,
      caller: input.caller,
    });
  } else if (input.caller?.uid && !isStaffCreator) {
    // CUSTOMER TICKET WITHOUT AN ORDER: there is no order binding to prove the
    // branch, yet branch staff still get paged on `branch_<branchId>_tickets`.
    // `branchId` must name a real, active `branches/{branchId}` document — an
    // arbitrary or inactive branch id is refused (404, no ticket written)
    // rather than silently routed. HTTP /tickets/create always passes
    // caller=req.user (with uid); caller-less internal module calls keep their
    // legacy behavior. Branch refusals share one code/status (no oracle).
    assertTicketDocumentId(input.branchId, "branchId");
    const branchSnap = await db.collection("branches").doc(input.branchId).get();
    const branchData = branchSnap?.exists
      ? ((branchSnap.data() || {}) as Record<string, any>)
      : null;
    if (!branchData || branchData.active === false || branchData.isActive === false) {
      throw serviceError(
        "TICKET_BRANCH_INVALID",
        "Ticket create: branch does not exist or is inactive",
        404
      );
    }
  }

  await assertTicketSpamGuards(customerId);

  const ticketNumber = generateTicketNumber();
  const now = new Date().toISOString();

  // `priority` was already resolved above (staff explicit choice/category
  // default; customers pinned to "medium") and reused in idempotent replay.

  const initialTimeline: TicketTimelineEvent[] = [
    {
      action: "ticket_created",
      actorId: customerId,
      actorName: input.customerName || "Customer",
      actorRole: "customer",
      // Timeline stores the subject for staff; it NEVER goes to push bodies.
      message: `Ticket raised: ${subject}`,
      timestamp: now,
    },
  ];

  const ticketData = {
    id: ticketId,
    ticketNumber,
    customerId,
    customerName: input.customerName,
    customerPhone: input.customerPhone || "",
    // P1-A: the VALIDATED id (or null) — never the raw client string.
    orderId: orderId || null,
    branchId: input.branchId,
    category: input.category,
    priority,
    status: "open" as TicketStatus,
    subject,
    description,
    attachments: input.attachments || [],
    assignedTo: {
      tier: "branch" as TicketTier,
    },
    timeline: initialTimeline,
    diagnostics: input.diagnostics || {},
    branchReminderSent: false,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    lastActivityAt: FieldValue.serverTimestamp(),
  };

  if (idempotencyKey) {
    // Transactional create-if-absent + burst counter: two concurrent retries of
    // the same intent converge on ONE document (the loser returns the winner's
    // ticket WITHOUT burning burst quota or re-running the ceiling), and two
    // concurrent DIFFERENT keys cannot both slip past the burst ceiling. The
    // `support_tickets` create trigger fires exactly once per real ticket.
    const result = await createTicketWithAtomicBurstGuard(
      ticketRef,
      ticketData,
      customerId,
      true
    );
    if (result.existing) return { ...result.existing, idempotentReplay: true };
  } else {
    await createTicketWithAtomicBurstGuard(ticketRef, ticketData, customerId, false);
  }

  return { ...ticketData };
}

/** Window-pruned creation timestamps from a rate-limit counter doc. Bounded to
 * `TICKET_CREATE_MAX_PER_WINDOW` (3) entries by construction: once pruned length
 * reaches the ceiling the transaction refuses before appending another entry. */
function prunedCounterTimestamps(
  data: Record<string, any> | undefined,
  nowMs: number
): number[] {
  const raw = Array.isArray(data?.recentMs) ? (data!.recentMs as unknown[]) : [];
  return raw.filter(
    (t): t is number =>
      typeof t === "number" && Number.isFinite(t) && nowMs - t < TICKET_CREATE_WINDOW_MS
  );
}

/**
 * Creates the ticket document AND records its creation timestamp in the
 * customer's persistent rate-limit counter (`support_ticket_rate_limits/{customerId}`)
 * in ONE Firestore transaction, so 20 parallel POST /tickets/create calls with
 * distinct idempotency keys (or no key) can never commit more than
 * TICKET_CREATE_MAX_PER_WINDOW (3) tickets inside the 10-minute window.
 *
 * Layering with `assertTicketSpamGuards` (which still runs just before this):
 *  - `assertTicketSpamGuards` stays as the pre-transaction filter for the OPEN
 *    ticket cap (`TICKET_TOO_MANY_OPEN` — needs a collection query, not a
 *    single-doc counter) and for legacy tickets created before the counter
 *    existed. Its infra-failure warn-and-proceed policy is unchanged.
 *  - THIS transaction is the authoritative atomic burst guard (`recentLimit`,
 *    3 per 10m). A rolled-back/retried transaction never consumes quota, and a
 *    counter/infrastructure failure inside the transaction aborts the ticket
 *    write (fail-closed on burst guard — never silently bypass it).
 *  - Scope matches `assertTicketSpamGuards` exactly: every NEW ticket creation
 *    path (customer, staff creator, or caller-less internal call), keyed or
 *    keyless. Idempotency replays never enter the counter check — they return
 *    at the pre-check above or via `existing` below with NO counter write.
 */
async function createTicketWithAtomicBurstGuard(
  ticketRef: FirebaseFirestore.DocumentReference,
  ticketData: Record<string, any>,
  customerId: string,
  enforceIdempotency: boolean
): Promise<{ existing: Record<string, any> | null }> {
  const counterRef = db.collection(TICKET_RATE_LIMIT_COLLECTION).doc(customerId);

  if (typeof (db as any).runTransaction === "function") {
    return db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
      // ALL reads before ANY writes (Firestore transaction requirement).
      // Read the counter FIRST and the ticket SECOND: if counter is full and
      // ticketSnap still reports absent, ticketSnap was read at a time >= the
      // counter read, so no same-key ticket can have committed between the two
      // reads and caused a false 429 on a concurrent same-key retry. Any commit
      // that does race our counter read trips Firestore's version conflict at
      // commit and re-runs this callback against fresh state.
      const counterSnap = await tx.get(counterRef);
      const ticketSnap = enforceIdempotency ? await tx.get(ticketRef) : null;

      if (ticketSnap?.exists) {
        // Lost a concurrent same-key race after the pre-check read: replay the
        // committed winner's ticket without consuming burst quota.
        return { existing: (ticketSnap.data() || {}) as Record<string, any> };
      }

      const nowMs = Date.now();
      const kept = prunedCounterTimestamps(counterSnap?.data(), nowMs);
      if (kept.length >= TICKET_CREATE_MAX_PER_WINDOW) {
        throw ticketBurstLimitError(customerId, kept.length);
      }

      // tx.set is synchronous on the real SDK (and mirrored so by test fakes).
      tx.set(
        counterRef,
        { recentMs: [...kept, nowMs], updatedAtMs: nowMs },
        { merge: true }
      );
      tx.set(ticketRef, ticketData);
      return { existing: null };
    });
  }

  // Non-transactional fallback ONLY for legacy test shims that do not implement
  // `runTransaction`. Production Firestore always takes the branch above.
  if (enforceIdempotency) {
    const snap = await ticketRef.get();
    if (snap.exists) return { existing: (snap.data() || {}) as Record<string, any> };
  }
  const counterSnap = await counterRef.get();
  const nowMs = Date.now();
  const kept = prunedCounterTimestamps(counterSnap?.data(), nowMs);
  if (kept.length >= TICKET_CREATE_MAX_PER_WINDOW) {
    throw ticketBurstLimitError(customerId, kept.length);
  }
  await counterRef.set({ recentMs: [...kept, nowMs], updatedAtMs: nowMs }, { merge: true });
  await ticketRef.set(ticketData);
  return { existing: null };
}

/**
 * Display-name resolution for a ticket message (review-5 finding 4).
 *
 * `senderName` used to be whatever the caller put in the request body, so a
 * customer could post as "Burgonomics Support" inside their own thread. The
 * display name is now derived from the SERVER-READ profile: `admins/{uid}`
 * first for staff (the registry carries the operator's real name), then
 * `users/{uid}`. The body value is ignored entirely.
 *
 * Reads are best-effort: a missing document or a read failure falls back to the
 * role label, never to caller input and never to a thrown write.
 */
const MAX_SENDER_NAME_LENGTH = 120;

function firstStoredName(data: Record<string, unknown> | undefined): string | null {
  for (const key of ["fullName", "name", "displayName"] as const) {
    const value = data?.[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) return trimmed.slice(0, MAX_SENDER_NAME_LENGTH);
    }
  }
  return null;
}

async function resolveTicketSenderName(uid: string, role: string): Promise<string> {
  const isStaff = STAFF_ROLES.has(role);
  if (!isValidTicketDocumentId(uid)) return isStaff ? "Staff" : "Customer";
  const collections = isStaff ? ["admins", "users"] : ["users"];
  for (const collectionName of collections) {
    try {
      const snap = await db.collection(collectionName).doc(uid).get();
      if (!snap.exists) continue;
      const name = firstStoredName(snap.data() as Record<string, unknown>);
      if (name) return name;
    } catch (err: any) {
      console.warn(
        `[Tickets] sender name lookup failed for ${collectionName}/${uid}:`,
        err?.message || err
      );
    }
  }
  return isStaff ? "Staff" : "Customer";
}

interface MessageCommitState {
  customerId?: string;
  ticketNumber?: string;
  branchId?: string;
  tier?: string;
  /** Set when a keyed retry found the message already stored (replay). */
  replay?: TicketTimelineEvent;
}

/**
 * The stored timeline row with `id`, or null. Timeline is a plain array on the
 * ticket document (arrayUnion appends), so a keyed retry can recognise its own
 * previously committed event without a separate idempotency ledger.
 */
function findTimelineEvent(
  ticket: Record<string, any> | undefined,
  id: string
): TicketTimelineEvent | null {
  const timeline = ticket?.timeline;
  if (!Array.isArray(timeline)) return null;
  for (const entry of timeline) {
    if (entry && typeof entry === "object" && (entry as any).id === id) {
      return entry as TicketTimelineEvent;
    }
  }
  return null;
}

/**
 * Builds the single transactional write for a ticket message.
 *
 * Terminal tickets: a STAFF reply keeps the historical guard (timeline +
 * updatedAt only). A CUSTOMER reply is different: leaving it terminal made the
 * reply invisible to every queue and to the reminder scheduler (which scans
 * only open/escalated/in_progress), so the customer was talking into a closed
 * room unless someone manually reopened. It now reopens to "open" in the SAME
 * write, re-bases lastActivityAt (the SLA clock) and appends a stable
 * `ticket_reopened` audit event. The stored `resolution` (the money record) is
 * never touched.
 */
export const TICKET_MESSAGE_RATE_WINDOW_MS = 60 * 1000;
export const TICKET_MESSAGE_RATE_MAX_PER_WINDOW = 10;
export const TICKET_MESSAGE_RATE_FIELD = "messageRateLimit";
const TICKET_MESSAGE_RATE_MAX_SENDERS = 32;

/**
 * H2 — per-sender, per-ticket message rate guard. Runs INSIDE the message
 * transaction against the transaction-fresh ticket state (so concurrent
 * sends serialize and cannot each spend the same slot). The state lives on
 * the ticket doc itself: no extra collection/index/query, and the same write
 * that appends the message records the consumed slot atomically. A customer
 * reply loop can no longer fan out unbounded staff pushes.
 */
function consumeTicketMessageRateSlot(
  liveTicket: Record<string, any>,
  senderId: string,
  nowMs: number
): Record<string, { windowStartMs: number; count: number }> {
  const raw = liveTicket?.[TICKET_MESSAGE_RATE_FIELD];
  const existing: Record<string, any> =
    raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const next: Record<string, { windowStartMs: number; count: number }> = {};
  const inWindow = (start: unknown, count: unknown): boolean =>
    typeof start === "number" &&
    typeof count === "number" &&
    Number.isFinite(start) &&
    Number.isFinite(count) &&
    count >= 0 &&
    // Treat a future windowStartMs (instance clock skew) as still in-window:
    // discarding the count on a negative elapsed time let a behind-clock
    // instance reset another instance's quota.
    nowMs - start < TICKET_MESSAGE_RATE_WINDOW_MS;

  for (const [key, entry] of Object.entries(existing)) {
    if (key === senderId || !entry || typeof entry !== "object") continue;
    const start = (entry as any).windowStartMs;
    const count = (entry as any).count;
    if (inWindow(start, count)) {
      next[key] = { windowStartMs: start, count };
    }
  }

  const own = existing[senderId];
  if (own && typeof own === "object" && inWindow((own as any).windowStartMs, (own as any).count)) {
    const windowStartMs = (own as any).windowStartMs as number;
    const count = (own as any).count as number;
    if (count >= TICKET_MESSAGE_RATE_MAX_PER_WINDOW) {
      throw serviceError(
        "TICKET_RATE_LIMITED",
        `Ticket message rate limit: sender ${senderId} exceeded ${TICKET_MESSAGE_RATE_MAX_PER_WINDOW} messages per ${TICKET_MESSAGE_RATE_WINDOW_MS}ms on this ticket`,
        429
      );
    }
    next[senderId] = { windowStartMs, count: count + 1 };
    return next;
  }

  next[senderId] = { windowStartMs: nowMs, count: 1 };
  const keys = Object.keys(next);
  if (keys.length > TICKET_MESSAGE_RATE_MAX_SENDERS) {
    // Bounded map: keep the current sender plus the most recent other senders.
    const ordered = keys
      .filter((key) => key !== senderId)
      .sort((a, b) => next[b].windowStartMs - next[a].windowStartMs)
      .slice(0, TICKET_MESSAGE_RATE_MAX_SENDERS - 1);
    const bounded: Record<string, { windowStartMs: number; count: number }> = {
      [senderId]: next[senderId],
    };
    for (const key of ordered) bounded[key] = next[key];
    return bounded;
  }
  return next;
}

function buildTicketMessageWrite(params: {
  liveTicket: Record<string, any>;
  event: TicketTimelineEvent;
  senderId: string;
  senderName: string;
  senderRole: string;
  isInternalNote: boolean;
  isCustomerAuthor: boolean;
  messageId: string;
  rateLimitState: Record<string, { windowStartMs: number; count: number }>;
}): { payload: Record<string, any>; reopenEvent: TicketTimelineEvent | null } {
  const terminalStatus =
    params.liveTicket.status === "resolved" || params.liveTicket.status === "closed";
  const reopen = terminalStatus && params.isCustomerAuthor && !params.isInternalNote;
  const reopenEvent: TicketTimelineEvent | null = reopen
    ? {
        id: `reopen_${params.messageId}`,
        action: "ticket_reopened",
        actorId: params.senderId,
        actorName: params.senderName,
        actorRole: "customer",
        message: `Reopened from ${params.liveTicket.status} by a customer reply.`,
        timestamp: params.event.timestamp,
      }
    : null;

  const payload: Record<string, any> = {
    // arrayUnion accepts multiple elements: the reply and the reopen audit row
    // land atomically in one write (never one without the other).
    timeline: reopenEvent
      ? FieldValue.arrayUnion(params.event, reopenEvent)
      : FieldValue.arrayUnion(params.event),
    // Rate-guard state rides the SAME atomic write as the message.
    [TICKET_MESSAGE_RATE_FIELD]: params.rateLimitState,
    updatedAt: FieldValue.serverTimestamp(),
  };

  if (!params.isInternalNote && (!terminalStatus || reopen)) {
    if (reopen) {
      // Tier consistency on reopen. The ladder is upward-only (escalateTicket
      // refuses to demote, and the scheduler reads currentTier from
      // assignedTo.tier), so a ticket that was assigned above branch keeps its
      // tier and re-enters the queue as `escalated` - never `open` with a high
      // tier, which no transition produces. A branch-tier ticket reopens as
      // plain `open`. Either way lastActivityAt re-bases the SLA clock, so the
      // next hop is measured from the customer's new activity.
      const assignedTier =
        params.liveTicket.assignedTo?.tier ?? params.liveTicket.escalationTier;
      const aboveBranch = (ticketTierRank(assignedTier) ?? 0) > 0;
      payload.status = aboveBranch ? "escalated" : "open";
    } else {
      const assignedTier =
        params.liveTicket.assignedTo?.tier ?? params.liveTicket.escalationTier;
      const aboveBranch = (ticketTierRank(assignedTier) ?? 0) > 0;
      // A reply must never demote an escalated ticket to open/in_progress
      // while its assigned tier stays high (no transition produces that
      // combination, and the partner contract treats `escalated` as live).
      payload.status = aboveBranch
        ? "escalated"
        : params.senderRole === "customer"
          ? "open"
          : "in_progress";
    }
    payload.lastActivityAt = FieldValue.serverTimestamp();
  }
  if (reopen) {
    payload.reopenedAt = FieldValue.serverTimestamp();
    payload.reopenedFrom = params.liveTicket.status;
    // Mark the one-time branch reminder as already consumed: the reopen itself
    // pages staff (pendingCustomerReplyAlertId below) and the escalation clock
    // restarts from lastActivityAt. Leaving it armed would let the scheduler's
    // createdAt-based first reminder fire a stale "open for over 60 mins" page
    // on the next tick for an old ticket that was just answered.
    // The alert-sent markers from the previous cycle must not stand as if the
    // new activity had already been alerted. A pending (undelivered) escalation
    // alert is intentionally left in place: its retry still owes a page.
    payload.branchReminderSent = true;
    payload.escalationAlertSentEventId = null;
    payload.lastEscalationAlertSentAt = null;
  }
  if (params.isCustomerAuthor && !params.isInternalNote) {
    // Durable retry marker for the post-commit staff page: the dispatch below
    // is fire-once, so a transport failure would otherwise lose the page with
    // no record that it was owed. The scheduler retries it on the same ledger
    // id and clears this only after a full fan-out.
    payload.pendingCustomerReplyAlertId = params.messageId;
  }
  return { payload, reopenEvent };
}

/**
 * Adds a message or reply to a support ticket thread.
 *
 * B5-S1 reply honesty: sender identity/role are server-derived from the
 * verified caller when present — a body-supplied senderRole can no longer
 * flip a customer reply into a staff reply (or vice versa). The DISPLAY NAME is
 * likewise server-derived from the stored profile (review-5 finding 4); a
 * caller-chosen `senderName` is ignored. Empty/overlong text is rejected, never
 * silently stored.
 */
export async function addTicketMessage(params: {
  ticketId: string;
  senderId: string;
  /** Accepted for wire compatibility only — IGNORED; the name is server-derived. */
  senderName?: string;
  senderRole: string;
  text: string;
  /**
   * "internal" = staff-only note (never shown to the customer, never pushed).
   * Absent or "customer" = the normal customer-visible reply.
   */
  visibility?: "customer" | "internal";
  /**
   * Optional client retry key. Same key from the same caller -> the SAME stored
   * timeline message (a retried reply is never posted or pushed twice).
   */
  idempotencyKey?: string;
  caller?: TicketCaller;
}) {
  const { ticketId, text, caller } = params;
  const senderId = caller?.uid || params.senderId;
  // The verified caller is the identity authority: its role decides, and a
  // caller WITHOUT a role is a customer. The body value is only a legacy
  // fallback for caller-less module calls (which are refused below anyway).
  const senderRole = caller ? caller.role || "customer" : params.senderRole;
  if (!ticketId || !senderId) {
    throw serviceError("TICKET_INVALID_INPUT", "Ticket message: missing ticketId/senderId", 400);
  }
  // H1: single-segment ids only, before any `.doc()` path is built.
  assertTicketDocumentId(ticketId, "message ticketId");
  assertTicketDocumentId(senderId, "message senderId");
  const cleanText = String(text || "").trim();
  if (cleanText.length < 1) {
    throw serviceError("TICKET_MESSAGE_EMPTY", "Ticket message: empty text", 400);
  }
  if (cleanText.length > 2000) {
    throw serviceError("TICKET_INVALID_INPUT", "Ticket message: text over 2000 chars", 400);
  }
  const ticketRef = db.collection("support_tickets").doc(ticketId);

  // Visibility (Loop 57/58 adversarial finding): identity is already bound
  // above (caller.uid wins over body), but binding alone doesn't check
  // VISIBILITY — any authed customer could still write to anyone's ticket.
  const ticketSnap = await ticketRef.get();
  if (!ticketSnap.exists) {
    throw serviceError("TICKET_NOT_FOUND", `Ticket ${ticketId} not found`, 404);
  }
  const ticket = ticketSnap.data() as any;
  if (!caller || !caller.uid) {
    // Fail-closed: a caller-less message previously skipped the visibility
    // check entirely. Route requireAuth always binds req.user, so the only
    // "caller-less" calls are direct module calls - reject rather than trust
    // the body's senderId.
    throw serviceError("TICKET_FORBIDDEN", "Forbidden: caller is required to message tickets", 403);
  }
  if (caller && caller.uid) {
    if (!caller.role || !STAFF_ROLES.has(caller.role)) {
      if (ticket.customerId !== caller.uid) {
        throw serviceError(
          "TICKET_FORBIDDEN",
          "Forbidden: customers may only message their own tickets",
          403
        );
      }
    } else {
      // Loop 7 hardening (fail-closed): scoped staff MUST prove the branch.
      assertTicketBranchAccess(caller, ticket.branchId, "message tickets");
    }
  }

  // Visibility: an internal note is staff-only. Only a VERIFIED staff caller
  // may request one; a customer asking for "internal" is refused rather than
  // silently storing a note they could never see. Missing = "customer", so
  // every existing client keeps today's reply behavior.
  const visibility: "customer" | "internal" =
    params.visibility === "internal" ? "internal" : "customer";
  if (visibility === "internal" && (!caller.role || !STAFF_ROLES.has(caller.role))) {
    throw serviceError("TICKET_FORBIDDEN", "Forbidden: only staff may add internal notes", 403);
  }

  // Stable id for THIS persisted message: the push announces exactly one
  // stored event, so a retried request (or a replayed caller) cannot page the
  // customer twice for the same message. With a client idempotency key the id
  // is DERIVED (uid-bound), so a retry lands on the same event instead of
  // appending a duplicate reply.
  const idempotencyKey = normalizeIdempotencyKey(params.idempotencyKey, "Ticket message");
  const messageId = idempotencyKey
    ? deriveIdempotentDocId("msg", senderId, idempotencyKey)
    : `msg_${crypto.randomUUID()}`;

  // Derived AFTER the visibility check so an unauthorised caller cannot probe
  // profile existence through this path.
  const senderName = await resolveTicketSenderName(senderId, senderRole);
  const eventTimestamp = new Date().toISOString();
  const isInternalNote = visibility === "internal";

  // IDEMPOTENT REPLAY: a keyed retry whose first attempt committed must answer
  // with the STORED event. Nothing is appended (no duplicate reply), nothing is
  // pushed (the first attempt already announced this message id), and the
  // customer-reply alert marker is left exactly as the original write set it
  // (the scheduler still owns that retry). Only keyed requests look: the legacy
  // random-id path can never find a match.
  if (idempotencyKey) {
    const stored = findTimelineEvent(ticket, messageId);
    if (stored) {
      // A REUSED key with different text/visibility must not be answered as
      // "already sent": the reply the operator believes was posted never was.
      // Internal notes keep a TEXT-FREE marker in the parent timeline (their
      // text lives only in staff_notes), so the marker cannot be compared.
      if (isInternalNote) return stored;
      const samePayload =
        String((stored as Record<string, any>).message ?? "") === cleanText &&
        String((stored as Record<string, any>).visibility ?? "customer") ===
          String(visibility ?? "customer");
      if (!samePayload) {
        throw serviceError(
          "IDEMPOTENCY_CONFLICT",
          "That idempotency key was already used for a different ticket message.",
          409
        );
      }
      return stored;
    }
  }

  // Staff-only notes live in `support_tickets/{ticketId}/staff_notes/{eventId}`
  // (rules: staff read, every client write denied). The parent ticket is
  // customer-readable as a WHOLE document, so its timeline only ever carries a
  // text-free marker for an internal note - the text must not exist there.
  // Resolved only for an internal note: a customer-visible reply must not
  // depend on a subcollection-capable harness at all.
  const staffNoteRef = isInternalNote ? ticketRef.collection("staff_notes").doc(messageId) : null;
  const staffNoteBase: Record<string, any> = {
    id: messageId,
    ticketId,
    action: "message_added",
    actorId: senderId,
    actorName: senderName,
    actorRole: senderRole,
    message: cleanText,
    visibility: "internal",
    timestamp: eventTimestamp,
    // Sort key for the partner thread merge (ISO strings are ordered, but a
    // numeric millisecond keeps legacy/mixed timestamp shapes comparable).
    atMs: Date.parse(eventTimestamp),
    createdAt: FieldValue.serverTimestamp(),
  };
  // W9-R5-F1: the note doc carries its OWN branch scope. Rules can only see a
  // document's fields, so a note without `branchId` could only be guarded by
  // the brand-wide `isStaff()` arm — which let a branch_owner/branch_staff of
  // ANY outlet read every branch's internal notes. Stamping the owning branch
  // (and customer) is what makes a branch-scoped read arm expressible; a
  // branchless ticket keeps `null`, and those legacy/unscoped notes stay
  // readable by brand/support (and by a regional operator whose city list
  // cannot be proven from the note alone).
  const staffNoteFor = (source: any): Record<string, any> => ({
    ...staffNoteBase,
    branchId: typeof source?.branchId === "string" ? source.branchId : null,
    customerId: typeof source?.customerId === "string" ? source.customerId : null,
  });

  const event: TicketTimelineEvent = {
    id: messageId,
    action: "message_added",
    // The parent ticket is customer-readable. For an internal note it carries
    // only a text-free, author-free marker: the staff author's identity and the
    // note text live in the staff-only staff_notes doc above.
    ...(isInternalNote ? {} : { actorId: senderId, actorName: senderName }),
    actorRole: senderRole,
    // NEVER on the parent for an internal note: only the staff_notes doc above
    // carries the text.
    ...(isInternalNote ? {} : { message: cleanText }),
    visibility,
    timestamp: eventTimestamp,
  };

  // Terminal re-check (and the visibility proof) MUST run on the
  // transaction-fresh document: the pre-read above can be stale by the time we
  // write, and a concurrent resolve landing in between would otherwise be
  // silently reopened. A customer reply on a terminal ticket NOW reopens it
  // (see buildTicketMessageWrite); a staff reply keeps the historical guard.
  const isCustomerAuthor = !caller.role || !STAFF_ROLES.has(caller.role);
  let committed: MessageCommitState = {
    customerId: ticket.customerId,
    ticketNumber: ticket.ticketNumber,
    branchId: ticket.branchId,
    tier: ticket.assignedTo?.tier,
  };
  if (db && typeof (db as any).runTransaction === "function") {
    try {
      committed = await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
        const liveSnap = await tx.get(ticketRef);
        if (!liveSnap.exists) {
          throw serviceError("TICKET_NOT_FOUND", `Ticket ${ticketId} not found`, 404);
        }
        const liveTicket = liveSnap.data() as any;
        if (!caller.role || !STAFF_ROLES.has(caller.role)) {
          if (liveTicket.customerId !== caller.uid) {
            throw serviceError(
              "TICKET_FORBIDDEN",
              "Forbidden: customers may only message their own tickets",
              403
            );
          }
        } else {
          assertTicketBranchAccess(caller, liveTicket.branchId, "message tickets");
        }
        // Re-check the key on the TRANSACTION-FRESH document: a concurrent
        // retry of the same key may have committed between the pre-read and
        // this write. Its stored event is the answer; we write nothing.
        if (idempotencyKey) {
          const stored = findTimelineEvent(liveTicket, messageId);
          if (stored) {
            return {
              customerId: liveTicket.customerId,
              ticketNumber: liveTicket.ticketNumber,
              branchId: liveTicket.branchId,
              tier: liveTicket.assignedTo?.tier,
              replay: stored,
            } as MessageCommitState;
          }
        }
        const rateLimitState = consumeTicketMessageRateSlot(
          liveTicket,
          senderId,
          Date.now()
        );
        const { payload } = buildTicketMessageWrite({
          liveTicket,
          event,
          senderId,
          senderName,
          senderRole,
          isInternalNote,
          isCustomerAuthor,
          messageId,
          rateLimitState,
        });
        // The staff note and the parent marker commit in the SAME
        // transaction: the marker can never point at a missing note (or the
        // note exist without the parent's audit-trail entry).
        if (staffNoteRef) {
          // The note's scope follows the TRANSACTION-FRESH ticket, so the
          // stored branch can never disagree with the ticket it belongs to.
          tx.set(staffNoteRef, staffNoteFor(liveTicket));
        }
        const txUpdate = (tx as any).update;
        if (typeof txUpdate === "function") {
          txUpdate.call(tx, ticketRef, payload);
        } else {
          tx.set(ticketRef, payload, { merge: true });
        }
        return {
          customerId: liveTicket.customerId,
          ticketNumber: liveTicket.ticketNumber,
          branchId: liveTicket.branchId,
          tier: liveTicket.assignedTo?.tier,
        };
      });
    } catch (err: any) {
      if (err?.code === 10 || err?.code === "ABORTED") {
        throw serviceError(
          "TICKET_MESSAGE_RETRY",
          `Ticket ${ticketId} is being updated concurrently — retry in a moment.`,
          503
        );
      }
      throw err;
    }
  } else {
    const rateLimitState = consumeTicketMessageRateSlot(ticket, senderId, Date.now());
    const { payload } = buildTicketMessageWrite({
      liveTicket: ticket,
      event,
      senderId,
      senderName,
      senderRole,
      isInternalNote,
      isCustomerAuthor,
      messageId,
      rateLimitState,
    });
    if (!isInternalNote) {
      await ticketRef.update(payload);
    } else {
      // No transaction in this harness: a batch keeps the two writes atomic.
      const batch = typeof (db as any).batch === "function" ? (db as any).batch() : null;
      if (batch && staffNoteRef) {
        batch.set(staffNoteRef, staffNoteFor(ticket));
        batch.update(ticketRef, payload);
        await batch.commit();
      } else if (staffNoteRef) {
        // Neither transaction nor batch (non-Firestore shim): no atomicity is
        // available. Write the note FIRST so the parent marker can never point
        // at text that was never stored.
        await staffNoteRef.set(staffNoteFor(ticket));
        await ticketRef.update(payload);
      } else {
        await ticketRef.update(payload);
      }
    }
    committed = {
      customerId: ticket.customerId,
      ticketNumber: ticket.ticketNumber,
      branchId: ticket.branchId,
      tier: ticket.assignedTo?.tier,
    };
  }

  // A transaction-fresh replay means another attempt of this same key already
  // committed while we were writing: return that stored event and dispatch
  // nothing (it was announced by the attempt that actually wrote it).
  if (committed.replay) return committed.replay;

  // Notify AFTER the message is committed — never inside a transaction, and
  // never in a way that can fail the write. Only a VERIFIED staff role pages
  // the customer (never the body-supplied role); a customer's own reply pages
  // nobody. An INTERNAL note pages nobody at all: it is staff-only text and
  // must never reach the customer's device.
  if (!isInternalNote) {
    await notifySupportReply({
      ticketId,
      customerId: committed.customerId || ticket.customerId,
      authorUid: senderId,
      authorRole: caller.role ?? "",
      messageId,
    });
    if (isCustomerAuthor) {
      // The customer half of the thread has no owner watching it: a customer
      // reply used to page nobody while the partner screen is a one-shot read.
      // Dispatch to the branch/tier alert topics with generic copy (never the
      // customer's text), at-most-once on the persisted message id. Post-commit
      // and caught: a push failure can never fail or roll back the message.
      // The pending marker written with the message makes a failed page
      // retryable from the reminder scheduler.
      try {
        const alertOutcome = await dispatchTicketEscalationAlert({
          ticketId,
          ticketNumber: committed.ticketNumber || ticket.ticketNumber || ticketId,
          branchId: committed.branchId || ticket.branchId,
          escalationLevel: escalationLevelForTier(
            committed.tier ?? ticket.assignedTo?.tier
          ),
          kind: "customer_reply",
          stableId: messageId,
        });
        if (alertOutcome === "sent" || alertOutcome === "already_sent") {
          await clearPendingCustomerReplyAlert(ticketRef, messageId);
        }
      } catch (err: any) {
        console.warn(
          `[Tickets] staff alert failed after customer reply commit for ${ticketId}:`,
          err?.message || err
        );
      }
    }
  }

  return event;
}

/**
 * Resolution lease (double-resolution guard hardening — lane 04).
 *
 * The status guard alone is check-then-act: it reads the pre-flight snapshot,
 * runs provider side effects, and writes the final resolution many awaits
 * later. Two concurrent resolutions BOTH pass it; the later write overwrites
 * the earlier `resolution` (the audit trail loses the action that actually
 * ran) and refund paths enter autoRefund twice (whose money safety then rides
 * only on the payments lane's own lease). This lease serializes resolutions:
 * the winner writes `resolutionClaim` in the SAME transaction that re-checks
 * the terminal status, the loser gets 409 TICKET_RESOLUTION_IN_PROGRESS, and
 * the claim is cleared on success and released best-effort on failure. A
 * crashed resolver leaves the claim behind; the TTL lets the next staff
 * member retry without admin intervention.
 *
 * Fencing: the commit and the release are CONDITIONAL on the caller still
 * holding the claim it wrote (claimToken {claimedAt, actorUid} === the stored
 * resolutionClaim's {claimedAt, actorUid}). A
 * resolver whose lease expired and was taken over can therefore neither
 * overwrite the successor's resolution nor wipe the successor's claim.
 *
 * TTL sizing: the resolve routes live under the 60-second api function
 * timeout (index.ts), so a crashed instance cannot outlive a 2.5-minute
 * lease; anything longer would lock staff out for minutes of nothing.
 */
export const RESOLUTION_CLAIM_TTL_MS = 2.5 * 60 * 1000;

type ClaimToken = { claimedAt: number; actorUid: string | null };
type ClaimedTicket = { ticket: Record<string, any>; claimToken: ClaimToken };

async function claimTicketResolution(
  ticketRef: FirebaseFirestore.DocumentReference,
  actorId: string,
  alreadyResolvedCode: "TICKET_ALREADY_RESOLVED" | "TICKET_NOT_PENDING"
): Promise<ClaimedTicket> {
  const claimedAt = Date.now();
  let ticket: Record<string, any>;
  try {
    ticket = await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
      const snap = await tx.get(ticketRef);
      if (!snap.exists) {
        throw serviceError("TICKET_NOT_FOUND", `Ticket ${ticketRef.id} not found`, 404);
      }
      const t = (snap.data() || {}) as Record<string, any>;
      if (t.status === "resolved" || t.status === "closed") {
        throw serviceError(
          alreadyResolvedCode,
          `Ticket ${ticketRef.id} is already ${t.status} — reopen it before resolving again.`,
          409
        );
      }
      const claim = t.resolutionClaim;
      if (
        claim &&
        typeof claim.claimedAt === "number" &&
        Date.now() - claim.claimedAt < RESOLUTION_CLAIM_TTL_MS
      ) {
        throw serviceError(
          "TICKET_RESOLUTION_IN_PROGRESS",
          `Ticket ${ticketRef.id} is being resolved by another staff member right now — try again in a moment.`,
          409
        );
      }
      tx.set(
        ticketRef,
        { resolutionClaim: { actorUid: actorId || null, claimedAt } },
        { merge: true }
      );
      return t;
    });
  } catch (err: any) {
    // Contention exhaustion (ABORTED / code 10) is a busy signal, not a
    // server fault: surface a typed retryable 503 instead of a bare 500.
    if (err?.code === 10 || err?.code === "ABORTED") {
      throw serviceError(
        "TICKET_RESOLUTION_RETRY",
        `Ticket ${ticketRef.id} is being updated concurrently — retry in a moment.`,
        503
      );
    }
    throw err;
  }
  return { ticket, claimToken: { claimedAt, actorUid: actorId || null } };
}

/**
 * Durable pending-resolution marker for the refund path.
 *
 * A refund can SETTLE at the gateway and then still fail to land on the
 * ticket when the resolution commit aborts (contention exhaustion). Without
 * a durable record written BEFORE the money moves, that ticket reopens with
 * no memory of the settled refund — and a corrected-amount retry derives a
 * NEW refundRequestId and refunds a second time. The marker closes the gap:
 * it is written before `autoRefund`, refreshed with the gateway refund id
 * the moment the refund settles, replayed by same-intent retries, refuses
 * different-intent retries while present, and is cleared by the resolution
 * commit that consumes it.
 */
type PendingResolutionMarker = {
  refundRequestId: string;
  action: string;
  /** Rupees for a partial refund; null for a full refund (amount uncapped here). */
  amount: number | null;
  amountRupees: number | null;
  amountPaise?: number | null;
  razorpayPaymentId: string | null;
  gatewayRefundId: string | null;
  refundId: string | null;
  status: "pending" | "settled";
  refundResult?: unknown;
  markedAt: number;
};

function pendingResolutionOf(ticket: Record<string, any>): PendingResolutionMarker | null {
  const marker = ticket?.pendingResolution;
  if (!marker || typeof marker !== "object" || typeof marker.refundRequestId !== "string" || !marker.refundRequestId) {
    return null;
  }
  return marker as PendingResolutionMarker;
}

function pendingRefundConflictError(
  ticketId: string,
  pending: PendingResolutionMarker
): Error & { code: string; statusCode: number } {
  return serviceError(
    "TICKET_PENDING_REFUND_CONFLICT",
    `Ticket ${ticketId} already has a refund in flight (request ${pending.refundRequestId}` +
      `${pending.amountRupees != null ? `, ₹${pending.amountRupees}` : ""}) that has not been committed as resolved — retry that same refund to finish resolving; a different amount cannot be issued beside it.`,
    409
  );
}

function gatewayRefundIdOf(result: any): string | null {
  const id = result?.id ?? result?.refundId ?? result?.gatewayRefundId;
  return typeof id === "string" && id ? id : null;
}

async function writePendingResolutionMarker(
  ticketRef: FirebaseFirestore.DocumentReference,
  claimToken: ClaimToken,
  marker: PendingResolutionMarker
): Promise<void> {
  // Its own transaction, deliberately separate from the resolution commit
  // (whose ABORTED is exactly the failure the marker exists to survive) —
  // but FENCED on the lease like every other resolution write. An
  // unconditional merge-set let a resolver whose lease expired during a
  // slow gateway call overwrite the successor's marker with its own intent
  // after the takeover. Losing the lease here aborts BEFORE any further
  // money movement (pre-refund write) or is swallowed by the caller's
  // best-effort post-settlement refresh (the claim-lost commit then fails
  // closed without touching the successor's state).
  try {
    await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
      const snap = await tx.get(ticketRef);
      const claim = snap.exists ? ((snap.data() || {}) as any).resolutionClaim : undefined;
      if (
        !snap.exists ||
        claim?.claimedAt !== claimToken.claimedAt ||
        (claim?.actorUid ?? null) !== claimToken.actorUid
      ) {
        throw serviceError(
          "TICKET_RESOLUTION_CLAIM_LOST",
          `Ticket ${ticketRef.id}: the resolution lease moved on before this write — no overwrite performed.`,
          409
        );
      }
      tx.set(
        ticketRef,
        { pendingResolution: marker, updatedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
    });
  } catch (err: any) {
    if (err?.code === 10 || err?.code === "ABORTED") {
      throw serviceError(
        "TICKET_RESOLUTION_RETRY",
        `Ticket ${ticketRef.id} pending-refund marker write aborted due to contention — retry in a moment.`,
        503
      );
    }
    throw err;
  }
}

/**
 * Proven PRE-GATEWAY refusals from `autoRefund`: each is thrown before any
 * gateway POST is attempted, so no money can have moved under this intent —
 * the captured payment does not match, the amount exceeds the remaining
 * refundable balance (or the order total), the order is already refunded, or
 * a full refund cannot be issued beside existing partials. For these (and
 * ONLY these) the pending marker is cleared and the refusal recorded, so a
 * corrected-amount retry is a fresh intent instead of a permanent
 * TICKET_PENDING_REFUND_CONFLICT. Every other failure (uncertain outcome,
 * 5xx, timeout, in-progress, reconciliation) KEEPS the marker: money may
 * already be out, and a different-amount retry must stay blocked.
 */
const PRE_GATEWAY_REFUND_REFUSAL_CODES = new Set([
  "NO_CAPTURED_PAYMENT",
  "REFUND_AMOUNT_EXCEEDS",
  "REFUND_EXCEEDS_REMAINING",
  "ALREADY_REFUNDED",
  "REFUND_PARTIALS_EXIST",
]);

function isProvenPreGatewayRefundRefusal(err: any): boolean {
  return PRE_GATEWAY_REFUND_REFUSAL_CODES.has(String(err?.code || ""));
}

/**
 * Clear OUR pending marker after a proven pre-gateway refusal and record the
 * refusal for staff. Conditional on still holding the resolution lease and
 * on the marker still being ours — a takeover's marker is never erased.
 * Best-effort: if the clear fails the marker stays (fail-closed conflict)
 * and the original refusal still propagates.
 */
async function clearPendingResolutionMarkerAfterRefusal(
  ticketRef: FirebaseFirestore.DocumentReference,
  claimToken: ClaimToken,
  marker: PendingResolutionMarker,
  err: any
): Promise<void> {
  try {
    await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
      const snap = await tx.get(ticketRef);
      if (!snap.exists) return;
      const live = (snap.data() || {}) as Record<string, any>;
      const claim = live.resolutionClaim;
      if (
        claim?.claimedAt !== claimToken.claimedAt ||
        (claim?.actorUid ?? null) !== claimToken.actorUid
      ) {
        return;
      }
      if (pendingResolutionOf(live)?.refundRequestId !== marker.refundRequestId) return;
      tx.set(
        ticketRef,
        {
          pendingResolution: FieldValue.delete(),
          lastRefundRefusal: {
            code: String(err?.code || ""),
            message: String(err?.message || err?.code || "").slice(0, 300),
            refundRequestId: marker.refundRequestId,
            action: marker.action,
            amountRupees: marker.amountRupees,
            razorpayPaymentId: marker.razorpayPaymentId,
            refusedAt: Date.now(),
          },
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
  } catch (clearErr: any) {
    console.warn(
      `[Tickets] pending-resolution marker clear after pre-gateway refusal failed for ${ticketRef.id}:`,
      clearErr?.message || clearErr
    );
  }
}

/**
 * Conditional final write: the resolution commits ONLY if this caller still
 * holds the lease. A takeover after TTL expiry makes this a typed 409 rather
 * than a silent overwrite of the successor's resolution.
 */
async function commitResolvedTicket(
  ticketRef: FirebaseFirestore.DocumentReference,
  claimToken: ClaimToken,
  payload: Record<string, any>
): Promise<void> {
  try {
    await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
      const snap = await tx.get(ticketRef);
      const claim = snap.exists ? ((snap.data() || {}) as any).resolutionClaim : undefined;
      // Token = epoch ms + actor: two claims in the SAME millisecond (DS n-8)
      // must not be interchangeable, or a release could erase a successor.
      if (
        !snap.exists ||
        claim?.claimedAt !== claimToken.claimedAt ||
        (claim?.actorUid ?? null) !== claimToken.actorUid
      ) {
        throw serviceError(
          "TICKET_RESOLUTION_CLAIM_LOST",
          `Ticket ${ticketRef.id}: the resolution lease moved on before this write — no overwrite performed.`,
          409
        );
      }
      // set+merge (not update): identical effect on an existing doc and usable
      // by every Firestore shim in the suite (Transaction.update coverage is
      // sparse there).
      tx.set(ticketRef, payload, { merge: true });
    });
  } catch (err: any) {
    // Commit contention (ABORTED / code 10 after the SDK's own retries) is
    // retryable, never a bare 500: for the refund path the settled refund is
    // already durable in the pending-resolution marker, so a same-intent
    // retry replays it instead of refunding again.
    if (err?.code === 10 || err?.code === "ABORTED") {
      throw serviceError(
        "TICKET_RESOLUTION_RETRY",
        `Ticket ${ticketRef.id} resolution commit aborted due to contention — retry in a moment.`,
        503
      );
    }
    throw err;
  }
}

/** Best-effort conditional lease release after a failed resolution. */
async function releaseResolutionClaim(
  ticketRef: FirebaseFirestore.DocumentReference,
  claimToken: ClaimToken
): Promise<void> {
  try {
    await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
      const snap = await tx.get(ticketRef);
      const claim = snap.exists ? ((snap.data() || {}) as any).resolutionClaim : undefined;
      // Never erase a claim this caller no longer holds (takeover safety).
      if (
        claim?.claimedAt !== claimToken.claimedAt ||
        (claim?.actorUid ?? null) !== claimToken.actorUid
      ) {
        return;
      }
      tx.set(ticketRef, { resolutionClaim: FieldValue.delete() }, { merge: true });
    });
  } catch (err: any) {
    console.warn(
      `[Tickets] resolution claim release failed for ${ticketRef.id}:`,
      err?.message || err
    );
  }
}

/**
 * Loyalty is retired (owner decision 2026-11-20: "Loyalty no: hide coins, tiers
 * and points everywhere"). A ticket resolution asking for a coin credit is
 * refused BEFORE the claim lease, so it can never burn a resolution lease or
 * mint a balance no screen shows and no checkout can spend. Historical
 * coin_transactions rows and existing balances are left exactly as they are.
 */
function refuseRetiredLoyalty(): never {
  throw serviceError(
    "LOYALTY_RETIRED",
    "Grill Coins are retired. Resolve the ticket with a refund, coupon or explanation instead.",
    409
  );
}

/**
 * Resolves a ticket with specific action (full/partial refund, coupon, loyalty credit, or explanation).
 */
export async function resolveTicket(input: ResolveTicketInput) {
  const { ticketId, resolvedBy, action, amount, couponCode, notes } = input;
  // Optional in the request schema, and undefined would fail the ticket write
  // after a refund has already left.
  const resolvedByName = input.resolvedByName || "Staff";
  // Staff-only transition, enforced server-side even if the route miswires.
  assertStaff(input.caller, "resolve tickets");
  assertTicketDocumentId(ticketId, "resolve ticketId");
  const actorId = input.caller?.uid || resolvedBy;
  const ticketRef = db.collection("support_tickets").doc(ticketId);
  const ticketSnap = await ticketRef.get();

  if (!ticketSnap.exists) {
    throw serviceError("TICKET_NOT_FOUND", `Ticket ${ticketId} not found`, 404);
  }

  const ticket = ticketSnap.data()!;
  let refundResult: any = null;

  // Loop 7: branch scoping (mirrors addTicketMessage) — any staff role on
  // the route must not close another branch's ticket. Brand roles bypass.
  // Loop 7 hardening (fail-closed): scoped staff MUST prove the ticket's
  // branch. Missing/empty/mismatched branchIds -> 403 BEFORE side effects.
  assertTicketBranchAccess(input.caller, ticket.branchId, "resolve tickets");
  // Refund release gate: branch roles may resolve non-money actions on
  // their branch, but only brand_owner/developer/support may release money.
  // Before the lease and any side effect, so a refused refund burns nothing.
  assertTicketRefundReleaseAccess(input.caller, action);

  // Double-refund guard (Loop 57 adversarial finding): a resolved/closed
  // ticket must never resolve again. The second pass would re-fire autoRefund
  // (caller-distinct idempotency keys per call) and double-pay the customer.
  if (ticket.status === "resolved" || ticket.status === "closed") {
    throw serviceError(
      "TICKET_ALREADY_RESOLVED",
      `Ticket ${ticketId} is already ${ticket.status} — reopen it before resolving again.`,
      409
    );
  }

  // Pure input validation runs BEFORE the lease: a bad amount must not burn a
  // claim (and manufacture a transient 409 for a legitimate concurrent
  // resolver). Only ticket-dependent checks stay under the lease.
  if (action === "partial_refund" && !(typeof amount === "number" && amount > 0)) {
    throw serviceError(
      "TICKET_REFUND_AMOUNT_REQUIRED",
      "Partial refund needs an amount greater than zero — use full refund for the whole order.",
      400
    );
  }
  if (action === "loyalty_credit") {
    refuseRetiredLoyalty();
  }

  // Atomic resolution lease (race hardening): the pre-read guard above is a
  // fast path only. The authoritative check runs in a transaction with the
  // claim write, so two concurrent resolutions cannot BOTH pass it — the
  // loser 409s before any side effect (refund/credit/notification).
  const { ticket: liveTicket, claimToken } = await claimTicketResolution(
    ticketRef,
    actorId,
    "TICKET_ALREADY_RESOLVED"
  );
  const transitionId = `res_${ticketId}_${claimToken.claimedAt}`;
  const customerId =
    typeof liveTicket.customerId === "string" && liveTicket.customerId
      ? liveTicket.customerId
      : typeof ticket.customerId === "string"
        ? ticket.customerId
        : "";

  let resolutionCommitted = false;
  let resolution: Record<string, any> = {};
  try {
    // Re-assert branch access against the transaction-fresh snapshot: every
    // other decision moved onto it, so authorization must too.
    assertTicketBranchAccess(input.caller, liveTicket.branchId, "resolve tickets");
    // Re-assert the refund-release gate on the transaction-fresh path too,
    // immediately before any gateway call.
    assertTicketRefundReleaseAccess(input.caller, action);

    // Non-money closes must not consume a pending refund marker: the
    // commit below deletes it, which would erase the durable record of a
    // settled/uncertain refund and close the ticket as if no money moved.
    // The refund path replays/commits the marker; note/explanation paths
    // refuse beside it (same conflict the refund path raises for a
    // different intent).
    if (action !== "full_refund" && action !== "partial_refund") {
      const pending = pendingResolutionOf(liveTicket);
      if (pending) throw pendingRefundConflictError(ticketId, pending);
    }

  // 1. If full or partial refund, trigger payment autoRefund with Route split reversal.
  // Fail LOUD when no captured payment exists: the old code left refundResult
  // null and still closed the ticket as resolved — staff saw success, the
  // customer never got money, and the closed ticket removed all recourse.
  if (action === "full_refund" || action === "partial_refund") {
    if (!liveTicket.orderId) {
      throw serviceError(
        "TICKET_REFUND_NO_ORDER",
        "Cannot refund: ticket has no linked order (guest ticket — refund via Razorpay dashboard).",
        400
      );
    }
    assertTicketDocumentId(liveTicket.orderId, "resolve linked orderId");
    const orderSnap = await db.collection("orders").doc(liveTicket.orderId).get();
    if (!orderSnap.exists) {
      throw serviceError(
        "TICKET_NOT_FOUND",
        `Cannot refund: linked order ${liveTicket.orderId} not found.`,
        404
      );
    }
    const order = orderSnap.data()!;
    // P1-A: re-prove ownership against the TRANSACTION-FRESH ticket before a
    // single rupee moves. Creation-time binding is not enough on its own:
    // legacy tickets (and any ticket written before this guard shipped) may
    // still point at a foreign order, and the resolution lease changed the
    // snapshot underneath the pre-read.
    await assertTicketOrderStillMatches(liveTicket);
    // NOTE: second-charge protection lives in autoRefund itself. Its identity is
    // the durable refund request id derived below (ticket + action + payment +
    // amount): a retry of THIS exact intent replays the stored receipt, while a
    // corrected amount is a distinct intent that must still satisfy the
    // cumulative captured cap and the ALREADY_REFUNDED guard. The resolution
    // lease above stops two concurrent resolutions (and the status guard stops
    // re-resolution of this ticket).
    // Captured-payment proof, both storage shapes: nested server writes AND
    // the webhook's dotted-literal merge-set form (webhookHandler writes
    // "payment.razorpayPaymentId" literally — reading only the nested shape
    // falsely refused legit refunds on webhook-paid orders).
    const razorpayPaymentId =
      order.payment?.razorpayPaymentId ||
      order["payment.razorpayPaymentId"] ||
      liveTicket.diagnostics?.razorpayPaymentId;
    if (!razorpayPaymentId) {
      throw serviceError(
        "TICKET_REFUND_NO_PAYMENT",
        "Cannot refund: no captured Razorpay payment found for this order (COD or unpaid).",
        400
      );
    }
    // The idempotency key MUST include the money variables: a corrected-amount
    // retry that reused the ticket+action key would replay the earlier receipt
    // and record the new amount as resolved. Scoped to this payment too, so a
    // different captured payment can never collide with the previous intent.
    const ticketDigest = crypto
      .createHash("sha256")
      .update(
        JSON.stringify([
          ticketId,
          action,
          razorpayPaymentId,
          action === "partial_refund" ? amount ?? null : null,
        ])
      )
      .digest("hex")
      .slice(0, 32);
    const deterministicRequestId = `tkt_${ticketDigest}`;
    const refundAmountRupees = action === "partial_refund" ? amount ?? null : null;
    // Pending-resolution replay: a prior attempt may already have settled
    // this refund and then lost its resolution commit. The durable marker
    // is the ticket's only memory of that money — a DIFFERENT intent
    // (corrected amount, other action/payment) must never refund again
    // beside it, and the SAME intent replays the settled receipt below.
    const existingPending = pendingResolutionOf(liveTicket);
    if (existingPending && existingPending.refundRequestId !== deterministicRequestId) {
      throw pendingRefundConflictError(ticketId, existingPending);
    }
    const settledGatewayRefundId = existingPending ? gatewayRefundIdOf(existingPending) : null;
    if (existingPending && settledGatewayRefundId && existingPending.status === "settled") {
      // Settled on a previous attempt whose commit aborted: replay the
      // recorded receipt into THIS commit instead of calling the gateway
      // (or autoRefund's replay) again.
      refundResult =
        existingPending.refundResult ??
        {
          id: settledGatewayRefundId,
          refundId: settledGatewayRefundId,
          gatewayRefundId: settledGatewayRefundId,
          payment_id: razorpayPaymentId,
          amountRupees: refundAmountRupees,
          status: "processed",
          reused: true,
        };
    } else {
    // Identity payload: the operator's free-text notes are NOT part of it (they
    // land on the resolution record below). A retry after a failed gateway call
    // with edited notes must replay the SAME request instead of a 409 conflict.
    const refundReason = `Ticket ${liveTicket.ticketNumber || ticketId} resolution: ${action}`;
    // Durable BEFORE the money moves: if the process dies or the resolution
    // commit aborts after the gateway settles, the ticket still carries the
    // intent (and, after the call below, the gateway refund id). A failed
    // marker write fails CLOSED here — no marker, no refund.
    const pendingMarker: PendingResolutionMarker = {
      refundRequestId: deterministicRequestId,
      action,
      amount: refundAmountRupees,
      amountRupees: refundAmountRupees,
      razorpayPaymentId,
      gatewayRefundId: null,
      refundId: null,
      status: "pending",
      markedAt: Date.now(),
    };
    await writePendingResolutionMarker(ticketRef, claimToken, pendingMarker);
    try {
      refundResult = await autoRefund(
        {
          orderId: liveTicket.orderId,
          razorpayPaymentId,
          amountRupees: action === "partial_refund" ? amount : undefined,
          reason: refundReason,
          refundRequestId: deterministicRequestId,
        },
        // P1-A: hand the VERIFIED staff caller through so autoRefund's own
        // branch guard (`assertOrderBranchAccess`) runs. Passing nothing here
        // was the second half of the exploit: a caller-less refund skipped the
        // only remaining ownership check downstream of the ticket.
        input.caller
      );
    } catch (err: any) {
      // Proven pre-gateway refusal: no POST was made, so this intent never
      // moved money — clear its marker (recording the refusal) or a
      // corrected-amount retry would 409 forever beside it. Uncertain/5xx
      // failures keep the marker (see PRE_GATEWAY_REFUND_REFUSAL_CODES).
      if (isProvenPreGatewayRefundRefusal(err)) {
        await clearPendingResolutionMarkerAfterRefusal(ticketRef, claimToken, pendingMarker, err);
      }
      throw err;
    }
    // The refund has settled: refresh the marker with the gateway id BEFORE
    // the resolution commit, so an aborted commit leaves the settled receipt
    // on the ticket for the retry to replay. Best-effort — the commit below
    // records the same receipt, and a lost refresh still leaves the intent
    // marker (same-intent retries then replay via autoRefund's own ledger).
    try {
      const settledRefundId = gatewayRefundIdOf(refundResult);
      // A gateway `pending` is ACCEPTED, not settled: if it later fails, a
      // marker marked "settled" would replay a dead receipt without ever
      // consulting autoRefund's failure/retry state. Only a proven processed
      // status may claim settlement; otherwise the marker stays pending and a
      // retry re-enters autoRefund with the same deterministic id.
      const refundStatusWord = String((refundResult as any)?.status || "").toLowerCase();
      const provenSettled = refundStatusWord === "processed";
      await writePendingResolutionMarker(ticketRef, claimToken, {
        ...pendingMarker,
        gatewayRefundId: settledRefundId,
        refundId: settledRefundId,
        amountPaise: typeof refundResult?.amount === "number" ? refundResult.amount : null,
        status: provenSettled ? "settled" : "pending",
        refundResult: refundResult ?? null,
        markedAt: Date.now(),
      });
    } catch (err: any) {
      console.warn(
        `[Tickets] settled-refund marker refresh failed for ${ticketId}:`,
        err?.message || err
      );
    }
    }
  }

  // 2. Loyalty is retired (owner decision 2026-11-20), so a ticket resolution
  // asking for a coin credit was already refused BEFORE the claim lease: no
  // lease is burned and no money-equivalent points are minted. Nothing to do
  // here any more — the previous mint block is gone with the programme.

  resolution = {
    action,
    amount: amount || 0,
    couponCode: couponCode || null,
    refundResult,
    resolvedBy: actorId,
    resolvedByName,
    notes,
    resolvedAt: FieldValue.serverTimestamp(),
  };

  const event: TicketTimelineEvent = {
    action: "ticket_resolved",
    actorId,
    actorName: resolvedByName,
    actorRole: "staff",
    message: `Resolved with ${action.replace("_", " ")}: ${notes}`,
    timestamp: new Date().toISOString(),
  };

  await commitResolvedTicket(ticketRef, claimToken, {
    status: "resolved",
    resolution,
    // The lease is consumed by the resolution it guarded.
    resolutionClaim: FieldValue.delete(),
    // The resolution now durably carries the refund receipt; the
    // pending-resolution marker that guarded it is consumed.
    pendingResolution: FieldValue.delete(),
    timeline: FieldValue.arrayUnion(event),
    // Durable retry marker for the post-commit customer notice, committed
    // atomically with the resolution (a retried API call 409s as already
    // resolved, so the scheduler is the only retry path).
    ...(customerId
      ? {
          pendingResolutionNoticeId: transitionId,
          pendingResolutionNoticeRefunded: Boolean(refundResult),
          pendingResolutionNoticeOpen: true,
        }
      : {}),
    lastActivityAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  resolutionCommitted = true;
  } finally {
    if (!resolutionCommitted) {
      // Only the LEASE is released here. The pending-resolution marker is
      // NOT deleted here: the marker refresh after a settled refund is
      // best-effort, so "no gateway id on the marker" is not proof that no
      // money moved. Deleting it let a corrected-amount retry refund again; a
      // stuck marker only blocks retries until a human resolves the ticket.
      // The one exception is a proven pre-gateway refusal from autoRefund,
      // whose catch above clears the marker (and records the refusal) before
      // this finally runs — no POST, no money, no intent to protect.
      await releaseResolutionClaim(ticketRef, claimToken);
    }
  }

  // Customers never learned their ticket closed. Best-effort push (never
  // blocks resolution) dispatched AFTER the commit, through the classified
  // `supportReplies` sender: generic copy, no ticket number (contract §10),
  // refund named only when money actually moved. The claim timestamp makes the
  // resolution transition id stable, so a retried request cannot double-page.
  // Failure/unproven outcomes leave the durable marker for the scheduler;
  // proven delivery (or an already-sent ledger record) clears it.
  let resolutionNoticeOutcome: any = null;
  try {
    resolutionNoticeOutcome = await notifySupportResolution({
      ticketId,
      customerId,
      refunded: Boolean(refundResult),
      transitionId,
    });
  } catch (err: any) {
    console.warn(
      `[Tickets] resolution notice failed after resolve commit for ${ticketId}:`,
      err?.message || err
    );
  }
  if (customerId && supportNoticeOutcomeHandled(resolutionNoticeOutcome)) {
    try {
      await clearPendingResolutionNotice(ticketRef, transitionId);
    } catch (err: any) {
      console.warn(
        `[Tickets] failed to clear pending resolution notice for ${ticketId}:`,
        err?.message || err
      );
    }
  }

  return { success: true, ticketId, resolution };
}

/**
 * Escalates a ticket to Brand Support or Developer Team.
 */
export async function escalateTicket(input: EscalateTicketInput) {
  const { ticketId, targetTier, reason, escalatedBy } = input;
  const escalatedByName = input.escalatedByName || "Staff";
  // Staff-only transition, enforced server-side even if the route miswires.
  assertStaff(input.caller, "escalate tickets");
  assertTicketDocumentId(ticketId, "escalate ticketId");
  const actorId = input.caller?.uid || escalatedBy;
  const ticketRef = db.collection("support_tickets").doc(ticketId);
  const ticketSnap = await ticketRef.get();

  if (!ticketSnap.exists) {
    throw serviceError("TICKET_NOT_FOUND", `Ticket ${ticketId} not found`, 404);
  }

  const ticket = ticketSnap.data()!;
  let snapshotId: string | null = null;

  // Loop 7: branch scoping (mirrors addTicketMessage/resolveTicket) — staff
  // must not escalate another branch's ticket. Brand roles bypass.
  // Loop 7 hardening (fail-closed): scoped staff MUST prove the ticket's
  // branch. Missing/empty/mismatched branchIds -> 403 BEFORE side effects.
  assertTicketBranchAccess(input.caller, ticket.branchId, "escalate tickets");

  // Escalation is a MONOTONIC, non-terminal transition. Routes carry
  // requireRole(...) and firestore.rules lock status/assignedTo to the server,
  // but a miswired route must still refuse inside the function (the same
  // defence-in-depth pattern as assertStaff). Two writes are refused here:
  //   • a resolved/closed ticket re-opening through an "escalation";
  //   • a DEMOTION. L3 (developer_team) → L2 (brand_support) would silently
  //     walk the ladder backwards and page the wrong team.
  // Both refusals happen BEFORE the developer-team snapshot, the timeline
  // append, and any doc write.
  const ticketStatus = String(ticket.status || "").toLowerCase();
  if (ticketStatus === "resolved" || ticketStatus === "closed") {
    throw serviceError(
      "TICKET_ALREADY_RESOLVED",
      `Ticket ${ticketId} is already ${ticketStatus} — reopen it before escalating.`,
      409
    );
  }

  const targetRank = ticketTierRank(targetTier);
  if (targetRank === null) {
    // The input type is a closed union, but the value arrives through a route
    // body. An unknown target has no position on the ladder, so it is never
    // written.
    throw serviceError(
      "TICKET_ESCALATION_TIER_UNKNOWN",
      `Ticket ${ticketId} escalation target is not a known tier.`,
      409
    );
  }

  const currentTierValue = ticket.assignedTo?.tier;
  const currentRank = ticketTierRank(currentTierValue);
  if (currentTierValue != null && currentRank === null) {
    // Corrupt/legacy tier: refuse rather than guess a rank — a guess is exactly
    // how a real demotion gets mistaken for an upward move.
    throw serviceError(
      "TICKET_ESCALATION_TIER_UNKNOWN",
      `Ticket ${ticketId} carries an unrecognized tier — fix the ticket before escalating.`,
      409
    );
  }
  // Idempotent replay: this exact transition already committed (stable
  // timeline event id `esc_<ticketId>_<targetTier>`, or the legacy action-only
  // row). A retry whose first response was lost must succeed WITHOUT a
  // second timeline/SLA row, a second developer snapshot, or a second push.
  const transitionId = `esc_${ticketId}_${targetTier}`;
  const alreadyEscalated = Array.isArray(ticket.timeline)
    ? ticket.timeline.some(
        (entry: any) =>
          entry?.id === transitionId || entry?.action === `escalated_to_${targetTier}`
      )
    : false;
  if (alreadyEscalated) {
    // Already applied: refuse with the same typed 409 as a non-upward move,
    // but crucially BEFORE any snapshot, timeline append, or push — a retry
    // can never mint a duplicate SLA row (pinned by the notify suite).
    throw serviceError(
      "TICKET_ESCALATION_NOT_UPWARD",
      `Ticket ${ticketId} is already at ${targetTier} — escalation must move up a tier.`,
      409
    );
  }

  // An absent tier is the documented entry rung (currentTier() in
  // ticketReminder.scheduler.ts resolves it to "branch").
  if (targetRank <= (currentRank ?? 0)) {
    throw serviceError(
      "TICKET_ESCALATION_NOT_UPWARD",
      `Ticket ${ticketId} is already at ${currentTierValue || "branch"} — escalation must move up a tier.`,
      409
    );
  }

  // Developer snapshot/alert is deferred until AFTER the escalation
  // transaction commits (below): firing it here pages developers for an
  // escalation that may still 409 inside the transaction (concurrent
  // resolve / concurrent escalation), leaving a lie in the alert queue.

  const event: TicketTimelineEvent = {
    id: transitionId,
    action: `escalated_to_${targetTier}`,
    actorId,
    actorName: escalatedByName,
    actorRole: "staff",
    // The parent ticket (and its timeline) is customer-readable. The operator's
    // free-text reason can contain PII and is NOT persisted here: keep the
    // audit event but make its message generic.
    message: `Escalated to ${targetTier.replace("_", " ")}.`,
    timestamp: new Date().toISOString(),
  };

  const escalationCustomerId =
    typeof ticket.customerId === "string" && ticket.customerId ? ticket.customerId : "";
  const updateData: Record<string, any> = {
    status: "escalated",
    "assignedTo.tier": targetTier,
    timeline: FieldValue.arrayUnion(event),
    // Durable post-commit staff-alert retry marker (existing scheduler
    // pendingEscalationAlertId machinery) + customer-notice marker, stamped in
    // the SAME transaction as the transition. Manual escalation retries 409 on
    // the timeline marker, so the scheduler must own retry.
    pendingEscalationAlertId: transitionId,
    pendingEscalationTier: targetTier,
    ...(escalationCustomerId
      ? {
          pendingCustomerEscalationNoticeId: transitionId,
          pendingCustomerEscalationNoticeOpen: true,
        }
      : {}),
    lastActivityAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };

  // Server-owned transition: re-check terminal status, monotonic tier, and
  // the stable timeline id INSIDE a transaction, so two concurrent calls
  // cannot both append an SLA row. The loser either sees the winner's
  // committed event (idempotent no-op success) or a typed 409. Shims without
  // runTransaction keep the direct update (pre-checks above still apply).
  let alreadyApplied = false;
  if (db && typeof (db as any).runTransaction === "function") {
    try {
      alreadyApplied = await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
        const liveSnap = await tx.get(ticketRef);
        if (!liveSnap.exists) {
          throw serviceError("TICKET_NOT_FOUND", `Ticket ${ticketId} not found`, 404);
        }
        const live = (liveSnap.data() || {}) as Record<string, any>;
        const liveStatus = String(live.status || "").toLowerCase();
        if (liveStatus === "resolved" || liveStatus === "closed") {
          throw serviceError(
            "TICKET_ALREADY_RESOLVED",
            `Ticket ${ticketId} is already ${liveStatus} — reopen it before escalating.`,
            409
          );
        }
        const liveTimeline = Array.isArray(live.timeline) ? live.timeline : [];
        if (
          liveTimeline.some(
            (entry: any) =>
              entry?.id === transitionId || entry?.action === `escalated_to_${targetTier}`
          )
        ) {
          // Committed by a concurrent/earlier attempt — typed 409, no second row.
          throw serviceError(
            "TICKET_ESCALATION_NOT_UPWARD",
            `Ticket ${ticketId} is already at ${targetTier} — escalation must move up a tier.`,
            409
          );
        }
        const liveRank = ticketTierRank(live.assignedTo?.tier);
        if (targetRank <= (liveRank ?? 0)) {
          throw serviceError(
            "TICKET_ESCALATION_NOT_UPWARD",
            `Ticket ${ticketId} is already at ${live.assignedTo?.tier || "branch"} — escalation must move up a tier.`,
            409
          );
        }
        // tx.update keeps dotted-key (`assignedTo.tier`) field-path semantics;
        // set+merge is the fallback for shims whose transaction lacks update
        // (same pattern as commitResolvedTicket).
        const txUpdate = (tx as any).update;
        if (typeof txUpdate === "function") {
          txUpdate.call(tx, ticketRef, updateData);
        } else {
          tx.set(ticketRef, updateData, { merge: true });
        }
        return false;
      });
    } catch (err: any) {
      if (err?.code === 10 || err?.code === "ABORTED") {
        throw serviceError(
          "TICKET_ESCALATION_RETRY",
          `Ticket ${ticketId} is being updated concurrently — retry in a moment.`,
          503
        );
      }
      throw err;
    }
  } else {
    await ticketRef.update(updateData);
  }

  if (!alreadyApplied) {
    // Developer-team alert/snapshot fires only now that the transition has
    // committed — a transaction 409 above never reaches here. The
    // operator-supplied reason is NOT persisted: reporters paste PII into
    // free text and snapshots are staff-visible; fetch it via ticketId.
    // Best-effort post-commit: the escalation stands even if capture or the
    // snapshot-id write fails (a retry would 409 as already-escalated and
    // could never re-alert).
    if (targetTier === "developer_team") {
      try {
        snapshotId =
          (await captureErrorSnapshot({
            source: "tickets",
            severity: "high",
            message: `Escalated ticket ${ticket.ticketNumber} to developer team`,
            orderId: ticket.orderId,
            branchId: ticket.branchId,
            customerId: ticket.customerId,
            razorpayPaymentId: ticket.diagnostics?.razorpayPaymentId,
            porterOrderId: ticket.diagnostics?.porterOrderId,
            petpoojaOrderId: ticket.diagnostics?.petpoojaOrderId,
            errorStack: ticket.diagnostics?.errorStack,
            context: {
              ticketId,
              ticketNumber: ticket.ticketNumber,
              escalatedBy: escalatedByName,
            },
          })) || null;
      } catch (err: any) {
        console.warn(
          `[Tickets] developer snapshot capture failed after escalation commit for ${ticketId}:`,
          err?.message || err
        );
      }
      if (snapshotId) {
        try {
          if (typeof ticketRef.update === "function") {
            await ticketRef.update({ "diagnostics.errorSnapshotId": snapshotId });
          } else {
            await ticketRef.set({ "diagnostics.errorSnapshotId": snapshotId }, { merge: true });
          }
        } catch (err: any) {
          console.warn(
            `[Tickets] errorSnapshotId write failed after escalation commit for ${ticketId}:`,
            err?.message || err
          );
        }
      }
    }
    // Tier-aware STAFF alert, dispatched only after the transition committed
    // (a transaction 409 above never reaches here). The transition id is the
    // stable key: the shared dispatch ledger makes a replay at-most-once, so a
    // retried request can never page the tier twice. Best-effort: the
    // escalation stands even when the push fails; the pending marker then
    // lets the scheduler retry the owed alert.
    let staffAlertOutcome: any = null;
    try {
      staffAlertOutcome = await dispatchTicketEscalationAlert({
        ticketId,
        ticketNumber: ticket.ticketNumber || ticketId,
        branchId: ticket.branchId,
        escalationLevel: escalationLevelForTier(targetTier),
        kind: "escalation",
        // Operator reason is free text and may carry PII: never put it in a
        // push payload. Detail is reached via the ticket id.
        stableId: transitionId,
        retryFailed: false,
      });
    } catch (err: any) {
      console.warn(
        `[Tickets] staff tier alert failed after escalation commit for ${ticketId}:`,
        err?.message || err
      );
    }
    if (staffAlertOutcome === "sent" || staffAlertOutcome === "already_sent") {
      try {
        await clearPendingEscalationAlert(ticketRef, transitionId);
      } catch (err: any) {
        console.warn(
          `[Tickets] failed to clear pending escalation alert for ${ticketId}:`,
          err?.message || err
        );
      }
    }
    // Customer-visible escalation notice, dispatched after the transition is
    // committed. Copy is generic (no tier internals, no ticket number, no
    // operator reason) and the transition id makes a retry idempotent.
    let escalationNoticeOutcome: any = null;
    try {
      escalationNoticeOutcome = await notifySupportEscalation({
        ticketId,
        customerId: ticket.customerId,
        targetTier,
        transitionId,
      });
    } catch (err: any) {
      console.warn(
        `[Tickets] escalation notice failed after escalation commit for ${ticketId}:`,
        err?.message || err
      );
    }
    if (escalationCustomerId && supportNoticeOutcomeHandled(escalationNoticeOutcome)) {
      try {
        await clearPendingCustomerEscalationNotice(ticketRef, transitionId);
      } catch (err: any) {
        console.warn(
          `[Tickets] failed to clear pending customer escalation notice for ${ticketId}:`,
          err?.message || err
        );
      }
    }
  }

  return { success: true, ticketId, targetTier, snapshotId };
}
