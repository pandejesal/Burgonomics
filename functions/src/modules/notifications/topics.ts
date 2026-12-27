/**
 * FCM topic allowlist (Loop 4/120).
 *
 * Branch operational topics (branch_<id>_orders / branch_<id>_tickets) carry
 * KOT + escalation pushes. They were subscribable by ANY authenticated caller
 * (including customers): the route filter checked the topic SHAPE but never
 * the caller ROLE, so a customer could attach their own token to any branch
 * and receive that outlet's order-flow pushes. Branch topics are now
 * staff-only AND branch-scoped: non-admin staff may only subscribe to their
 * own branchIds, while brand admins and support keep all outlets. Role-gated
 * fan-out topics keep their existing checks. Pure function — unit tested in
 * tests/fcm.topics.test.ts.
 *
 * SUBSCRIBE vs PUBLISH are different authorities and are now enforced by
 * different functions below: a caller may be allowed to RECEIVE a topic it
 * may never SEND to. `authorizeHttpTopicPublish` (HTTP dispatch route) is
 * deliberately stricter than `filterSubscribableTopics`: global fan-out
 * topics (tickets_escalated / regional_managers / superadmins) are
 * brand/support-publish-only, branch topics are own-branch publish-only for
 * branch-scoped roles, and every HTTP publish is confined to allowlisted
 * data keys. Trusted server senders (templates, escalators, schedulers)
 * never pass through the HTTP authorizer — they publish via the send gate.
 */
export interface TopicCaller {
  role?: string;
  isBrandAdmin?: boolean;
  /** Assigned branch ids from the caller's claims (never a new claim). */
  branchIds?: string[];
}

/**
 * Normalizes the legacy claim shapes the partner app still ships: a string[]
 * `branchIds`, a string-shaped `branchIds`, and a singular `branchId`. Blanks
 * and duplicates are dropped so a scope can never widen by accident.
 */
export function normalizeBranchScope(...sources: unknown[]): string[] {
  const out: string[] = [];
  for (const source of sources) {
    const values = Array.isArray(source) ? source : [source];
    for (const value of values) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed || out.includes(trimmed)) continue;
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Strict-priority scope for an authority row (same contract as the RBAC
 * middleware): a present `branchIds` array is authoritative even when empty;
 * only when the array is absent do legacy singular fields (`branchId`, then
 * `assignedStoreId`) apply. Never union shapes: a stale singular field must
 * not widen or perpetuate a scope that the authoritative array no longer grants.
 */
export function authoritativeBranchScope(record: unknown): string[] {
  if (!record || typeof record !== "object" || Array.isArray(record)) return [];
  const data = record as Record<string, unknown>;
  if (Array.isArray(data.branchIds)) return normalizeBranchScope(data.branchIds);
  // Legacy string-shaped plural (`branchIds: "branch_A"`) is a single value.
  if (typeof data.branchIds === "string" && data.branchIds.trim()) {
    return normalizeBranchScope(data.branchIds);
  }
  if (typeof data.branchId === "string" && data.branchId.trim()) {
    return normalizeBranchScope(data.branchId);
  }
  if (typeof data.assignedStoreId === "string" && data.assignedStoreId.trim()) {
    return normalizeBranchScope(data.assignedStoreId);
  }
  return [];
}

function hasBrandAdminAuthority(
  role: string | undefined,
  isBrandAdmin: unknown
): boolean {
  const normalizedRole = typeof role === "string" && role ? role : undefined;
  // Mirror middleware.ts isBrandAdminClaim: contradictory signals veto rather
  // than granting brand authority from a single stray field.
  if (
    normalizedRole !== undefined &&
    normalizedRole !== "brand_owner" &&
    normalizedRole !== "developer"
  ) {
    return false;
  }
  if (isBrandAdmin === false) return false;
  return (
    isBrandAdmin === true ||
    normalizedRole === "brand_owner" ||
    normalizedRole === "developer"
  );
}

/**
 * Builds the topic caller from the authenticated claims already on `req.user`
 * (role / isBrandAdmin / branchIds / legacy branchId). No new claim is
 * introduced.
 */
export function topicCallerFromClaims(user: any): TopicCaller {
  const role = typeof user?.role === "string" ? user.role : undefined;
  return {
    role,
    isBrandAdmin: hasBrandAdminAuthority(role, user?.isBrandAdmin),
    branchIds: authoritativeBranchScope(user),
  };
}

const BRANCH_TOPIC_RE = /^branch_([A-Za-z0-9_-]+)_(orders|tickets)$/;
export const MAX_TOPICS_PER_CALL = 12;

/**
 * Topics the server actually publishes to (the full fan-out vocabulary).
 * Release is stricter about SHAPE than subscribe's per-topic matrix but
 * deliberately not about the caller's CURRENT branch scope.
 */
const KNOWN_TOPIC_RE =
  /^(branch_[A-Za-z0-9_-]+_(orders|tickets)|regional_managers|superadmins|tickets_escalated)$/;

export function filterSubscribableTopics(topics: unknown, caller: TopicCaller): string[] {
  if (!Array.isArray(topics)) return [];
  const { role, isBrandAdmin } = caller;
  const isStaff = !!role && role !== "customer";
  // Brand admins and support observe every outlet; every other staff role is
  // limited to the branchIds already carried by its claims.
  const seesAllBranches = isBrandAdmin === true || role === "support";
  const assignedBranches = Array.isArray(caller.branchIds)
    ? caller.branchIds.filter((b): b is string => typeof b === "string")
    : [];
  return [...new Set(topics)]
    .filter((t): t is string => typeof t === "string")
    .filter((t) => {
      // Staff-only: KOT order flow + ticket escalation pushes. Customers have
      // no legitimate use and must never observe another outlet's flow.
      if (BRANCH_TOPIC_RE.test(t)) {
        if (!isStaff) return false;
        if (seesAllBranches) return true;
        const branchId = BRANCH_TOPIC_RE.exec(t)?.[1] ?? "";
        return assignedBranches.includes(branchId);
      }
      if (t === "regional_managers") {
        return role === "regional_manager" || isBrandAdmin === true || role === "support";
      }
      if (t === "superadmins") return isBrandAdmin === true;
      // tickets_escalated is the cross-branch escalation fan-out: EVERY
      // ticket escalation (all branches) lands here. Subscribing all staff
      // (the old rule) paged branch_staff of outlet B with outlet A's
      // escalations. The audience is now brand/support/regional only —
      // branch staff still receive their own escalations on
      // branch_<id>_tickets (and POS/KOT alerts on branch_<id>_orders).
      if (t === "tickets_escalated") {
        return isBrandAdmin === true || role === "support" || role === "regional_manager";
      }
      return false;
    })
    .slice(0, MAX_TOPICS_PER_CALL);
}

/**
 * Topics a STAFF caller may RELEASE from a token it owns.
 *
 * Unsubscribe is the cleanup half of a branch/account switch: the topics to
 * release are the ones the token accumulated under a PREVIOUS branch scope,
 * so filtering against the caller's current branchIds (as subscribe does)
 * made exactly the stale topics unreleasable. Authorization here is
 * therefore:
 *   - token ownership (the route requires device_tokens/{token}.userId ===
 *     caller uid), plus
 *   - a staff role (customers have no operational topics to release), plus
 *   - a known published topic shape.
 * It is deliberately NOT branch-scoped: releasing a topic only ever narrows
 * what this token receives, and the token is proven to be the caller's.
 * Subscribe keeps its branch scope (filterSubscribableTopics above).
 */
export function filterReleasableTopics(topics: unknown, caller: TopicCaller): string[] {
  if (!Array.isArray(topics)) return [];
  const isStaff = !!caller.role && caller.role !== "customer";
  if (!isStaff) return [];
  return [...new Set(topics)]
    .filter((t): t is string => typeof t === "string")
    .filter((t) => KNOWN_TOPIC_RE.test(t))
    .slice(0, MAX_TOPICS_PER_CALL);
}

/**
 * Every fan-out topic a staff scope can legitimately hold, derived from the
 * SAME vocabulary the subscribe allowlist and the publishers use (never a
 * second hand-maintained list).
 *
 * A device token has no server-readable topic membership (FCM exposes no
 * "list topics for token"), so a suspension/demotion can only release the
 * topics the OLD authority could have attached. Callers diff this set for the
 * previous scope against the next one and unsubscribe the difference.
 */
export function topicsForStaffScope(caller: TopicCaller): string[] {
  const role = typeof caller.role === "string" ? caller.role : undefined;
  const isStaff = !!role && role !== "customer";
  if (!isStaff) return [];
  const isBrandAdmin = hasBrandAdminAuthority(role, caller.isBrandAdmin);
  const topics = new Set<string>();
  for (const branchId of normalizeBranchScope(caller.branchIds)) {
    topics.add(`branch_${branchId}_orders`);
    topics.add(`branch_${branchId}_tickets`);
  }
  if (isBrandAdmin) topics.add("superadmins");
  if (isBrandAdmin || role === "regional_manager" || role === "support") {
    topics.add("regional_managers");
    // Same audience as the subscribe gate above (cross-branch fan-out):
    // brand/support/regional only, never branch-scoped staff.
    topics.add("tickets_escalated");
  }
  return [...topics];
}

/**
 * Data keys an HTTP topic publish may carry. This is the vocabulary the
 * SERVER templates themselves emit (templates.ts KOT/ticket/refund,
 * notificationDispatcher, POS-pending alerts): ids and routing facts only.
 * Anything else — click_action/URL smuggling, free-form payloads — is
 * refused before transport. Trusted server senders do not pass through
 * this list; it binds only the HTTP dispatch route.
 */
export const HTTP_TOPIC_PUBLISH_DATA_KEYS: ReadonlySet<string> = new Set([
  "type",
  "orderId",
  "orderNumber",
  "ticketId",
  "ticketNumber",
  "branchId",
  "status",
  "fulfillmentType",
  "totalAmount",
  "amountPaise",
  "priority",
  "escalationLevel",
  "reason",
  "targetId",
  "stage",
]);

/**
 * Shared HTTP dispatch data-key allowlist check. Topic publishes and direct
 * token sends BOTH cross the HTTP boundary, so both must confine `data` to the
 * same server-template vocabulary (no click_action/URL smuggling, no arbitrary
 * payload keys). Trusted server senders bypass this.
 */
export function areHttpDispatchDataKeysAllowed(data: unknown): boolean {
  if (data === undefined || data === null) return true;
  if (typeof data !== "object" || Array.isArray(data)) return false;
  for (const key of Object.keys(data as Record<string, unknown>)) {
    if (!HTTP_TOPIC_PUBLISH_DATA_KEYS.has(key)) return false;
  }
  return true;
}

/** Fan-out topics with no branch of their own — global by definition. */
const GLOBAL_FANOUT_TOPICS: ReadonlySet<string> = new Set([
  "regional_managers",
  "superadmins",
  "tickets_escalated",
]);

export type TopicPublishDenyReason =
  | "not_staff"
  | "unknown_topic"
  | "global_topic_forbidden"
  | "branch_outside_scope"
  | "data_keys_forbidden";

export interface TopicPublishDecision {
  allowed: boolean;
  reason?: TopicPublishDenyReason;
  /** Owning branch parsed from a branch topic (undefined for fan-outs). */
  branchId?: string;
}

function isBrandAdminCaller(caller: TopicCaller): boolean {
  return hasBrandAdminAuthority(caller.role, caller.isBrandAdmin);
}

/**
 * HTTP topic-publish authorization (POST /notifications/dispatch, topic
 * path). Pure — unit tested in tests/fcm.topics.test.ts and the dispatch
 * route suite.
 *
 * Rules (fail closed, in order):
 *  1. staff role only (customers/anonymous never publish);
 *  2. topic must be a known published topic (branch_*, regional_managers,
 *     superadmins, tickets_escalated) — unknown shapes (`upcoming_*`, …)
 *     are refused;
 *  3. data keys, when present, must be within HTTP_TOPIC_PUBLISH_DATA_KEYS,
 *     and a `data.branchId` smuggled onto a branch topic must name THAT
 *     branch;
 *  4. global fan-out topics publish ONLY as brand/support
 *     (brand_owner/developer/support) — branch_owner, branch_staff and
 *     regional_manager are refused, so a low-privilege account can no
 *     longer fan arbitrary copy out to every escalation audience;
 *  5. branch topics publish as brand/support (any branch) or as a
 *     branch-scoped caller holding THAT branch in its assigned scope.
 *
 * The route answers one generic 403 for every denial (no scope oracle);
 * the reason here is for logs/tests only.
 */
export function authorizeHttpTopicPublish(
  caller: TopicCaller,
  topic: unknown,
  data?: Record<string, unknown> | null
): TopicPublishDecision {
  const deny = (reason: TopicPublishDenyReason, branchId?: string): TopicPublishDecision => ({
    allowed: false,
    reason,
    branchId,
  });
  const role = typeof caller.role === "string" ? caller.role : undefined;
  const isStaff = !!role && role !== "customer";
  if (!isStaff) return deny("not_staff");
  if (typeof topic !== "string" || !KNOWN_TOPIC_RE.test(topic)) {
    return deny("unknown_topic");
  }
  const branchMatch = BRANCH_TOPIC_RE.exec(topic);
  const topicBranchId = branchMatch ? branchMatch[1] : undefined;

  if (data && typeof data === "object" && !Array.isArray(data)) {
    if (!areHttpDispatchDataKeysAllowed(data)) {
      return deny("data_keys_forbidden", topicBranchId);
    }
    const dataBranchId = data.branchId;
    if (
      topicBranchId &&
      typeof dataBranchId === "string" &&
      dataBranchId.trim() &&
      dataBranchId.trim() !== topicBranchId
    ) {
      return deny("data_keys_forbidden", topicBranchId);
    }
  }

  const isGlobalPublisher = isBrandAdminCaller(caller) || role === "support";
  if (GLOBAL_FANOUT_TOPICS.has(topic)) {
    return isGlobalPublisher ? { allowed: true } : deny("global_topic_forbidden");
  }
  // Branch topic.
  if (isGlobalPublisher) return { allowed: true, branchId: topicBranchId };
  const assigned = normalizeBranchScope(caller.branchIds);
  if (topicBranchId && assigned.includes(topicBranchId)) {
    return { allowed: true, branchId: topicBranchId };
  }
  return deny("branch_outside_scope", topicBranchId);
}
