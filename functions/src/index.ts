// MUST stay the first import: it applies the production VPC connector through
// setGlobalOptions, which only reaches functions defined after it runs. Several
// imported modules define v2 functions at module load, so a call in this file's
// body would be too late for them. firebase.json's functions[].vpcConnector is
// NOT honoured by firebase-tools; see src/config/vpcEgress.ts.
import "./config/vpcEgress";
import { recheckPaymentSchema } from "./modules/payments/recheckPayment";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
// v2/identity has no user-delete trigger — v1 auth.user().onDelete is the
// only Auth deletion hook. (beforeUserCreated/SignedIn are create/sign-in only.)
import * as functionsV1 from "firebase-functions/v1";
// Only `FieldValue` is used (one call site below), so name the subpath instead
// of pulling the whole `firebase-admin` namespace into this module's graph.
import { FieldValue } from "firebase-admin/firestore";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import cors from "cors";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

// Security Middleware
import {
  requireAuth,
  requireAuthWithStaffRegistryScope,
  optionalAuthWithRevocationCheck,
  requireRole,
  requireAppCheck,
  verifyPetpoojaAuth,
  parseBearerToken,
  staffErrorStatus,
  AuthenticatedRequest,
} from "./core/middleware";
import { guardPetpoojaReplay } from "./core/petpoojaReplayGuard";
import { corsOriginError } from "./core/cors";
import { resolveClientAddress } from "./core/clientAddress";
import { isValidFirebaseTokenDocId, isValidFirestoreDocId } from "./core/docIds";
import {
  GLOBAL_RATE_LIMIT_TX_MAX_ATTEMPTS,
  GLOBAL_RATE_LIMIT_WINDOW_MS,
  consumeGlobalRateLimit,
} from "./core/rateLimitStore";
import { isJsonBodyMediaType, normalizeJsonMediaType } from "./core/jsonMediaType";
import {
  publicProviderOutcomes,
  publicQuoteOutcomes,
  respondInternalError,
  respondRouteError,
} from "./core/httpErrors";

// Modules
import {
  createPaymentOrder,
  verifyPayment,
  autoRefund,
  type CreateOrderParams,
} from "./modules/payments/razorpay.service";
import { handleRazorpayWebhook } from "./modules/payments/webhookHandler";
import { resolveCheckoutFees } from "./modules/payments/checkoutFees";
// The coupon authority's HTTP surface (one server-side source of truth for
// codes, discounts and redemptions).
import {
  handleCouponQuote,
  handleCouponUsage,
  handleCreateCoupon,
  handleIssueCoupon,
  handleListAvailableCoupons,
  handleListCoupons,
  handleSetCouponActive,
  couponQuoteSchema,
} from "./modules/coupons";
import {
  disposeRefundRequest,
  listRefundsForStaff,
} from "./modules/payments/refundRequests";
import {
  markCounterUpiReturn,
  counterReturnStateFromHeader,
} from "./modules/payments/counterReturn";
import {
  recordCodCashReturn,
  cashReturnStateFromHeader,
} from "./modules/payments/codCashReturn";
import { resolveDiscrepancy } from "./modules/payments/discrepancies";
// Franchise settlement (owner decision 2026-11-20): month-end statements.
// DELIBERATELY LAZY — see `loadSettlements`/`loadSettlementRoutes`/
// `loadCaptureRecovery` below. Only the `/settlements/*` routes (brand-only) and
// the two settlement schedulers need the stack.
//
// Petpooja: imported from the LEAF modules, never the barrel. The barrel also
// re-exports the debug-only sandbox relay (`testRunner`), so a barrel import
// made every hot KOT/stock webhook pay to parse it. The barrel export itself
// stays for other consumers (modules/petpooja/index.ts).
import {
  syncPetpoojaMenu,
  handlePetpoojaMenuWebhook,
  extractMenuRestId,
} from "./modules/petpooja/menuSyncWebhook";
import {
  handlePetpoojaStockWebhook,
  pushItemStockToPetpooja,
  isPosManagedStockPush,
} from "./modules/petpooja/item86ingSync";
// The POS-stock divergence ledger. Imported directly (not via the barrel) so
// the routes, their tests and the rules suite all name the same symbols.
import {
  reportPosSyncDivergence,
  resolvePosSyncDivergence,
} from "./modules/petpooja/posSyncDivergence";
// P1-K: the staff reconciliation entry for an ambiguous KOT. Imported directly
// (not via the barrel) so the route and its tests share one symbol.
import {
  resolvePetpoojaKotAmbiguity,
  pushOrderToPetpooja,
  queueOrderForPetpoojaRetry,
} from "./modules/petpooja/orderPush";
// Direct module import (not via the barrel): the /petpooja/menu-sync route's
// 503-vs-400 mapping is a pure helper kept testable without booting this app.
import { menuSyncFailureStatus, menuPushAck } from "./modules/petpooja/menuSyncWebhook";
import {
  isMenuSyncBusyError,
  isMenuSyncLeaseUnavailableError,
} from "./modules/petpooja/menuSyncLease";
import { getPetpoojaBranchStatus } from "./modules/petpooja/status";
// Direct module import: the documented Item On/Off reply body is a pure helper,
// unit-testable without booting this app.
import {
  stockWebhookReply,
  stockAuditOutcome,
  stockAuditPartialCount,
  summariseStockItemRef,
  handlePetpoojaWebhookDetailed,
  orderWebhookAuditOutcome,
  isPetpoojaWebhookRetryableError,
  // Staff review surface for the parked inbound-event queues (read + ACK only;
  // never re-applies a parked callback to an order or product).
  listUnmatchedPetpoojaOrders,
  listUnmatchedPetpoojaStock,
  isOpenUnmatchedParkRow,
  reviewUnmatchedPetpoojaOrder,
  reviewUnmatchedPetpoojaStock,
  reviewUnmatchedPetpoojaSchema,
  PetpoojaUnmatchedReviewError,
} from "./modules/petpooja/item86ingSync";
import { auditPetpoojaWebhook } from "./modules/petpooja/webhookAudit";
// Franchise bank identity: brand-only storage endpoints. This module does NOT
// pay out or create RazorpayX fund accounts (separate lane).
import {
  branchBankDetailsSchema,
  branchBankDetailsQuerySchema,
  BranchBankDetailsError,
  setBranchBankDetails,
  getBranchBankDetails,
} from "./modules/branches/bankDetails";
import {
  syncAllBranchesPetpoojaMenu,
  retryPendingPetpoojaOrdersWorker,
} from "./modules/petpooja/petpooja.scheduler";
import { posPendingAlertsWorker } from "./modules/petpooja/posPendingAlerts";
// POS cancellation: the Petpooja "Update Order Status" (status "-1") lane. The
// funnel records the intent; this worker retries it on the shared backoff.
import { retryPendingPetpoojaOrderCancelsWorker } from "./modules/petpooja/orderCancel";
// Sold-out timer: the missing reader for `products.disabledUntil` (the Partner
// app's "86 for 2 hours / rest of day" deadline).
import { restoreDueSoldOutItems } from "./modules/menu/soldOutTimer.scheduler";
// Porter is DELIBERATELY LAZY — see `loadPorter` below. The lane is retired and
// disabled by default, yet `porter.service` is ~2,100 lines that drags the
// dispatch webhooks, order gates, OTP and geo helpers. The routes stay (product
// decision): only their bodies import the service.
//
// The multi-provider dispatch router/webhooks are lazy too (`loadDispatch`), and
// so is `dispatch/readiness` (`loadDispatchReadiness`): importing the router's
// barrel binds all three provider adapters at module scope, and readiness binds
// the same three itself — the only three call sites are the Porter routes, which
// are lazy anyway, so keeping it eager would leave the adapters on every cold
// start for no benefit.
import {
  pollActiveShadowfaxOrdersWorker,
  retryPendingShadowfaxCancels,
  retryPendingShadowfaxReadySignals,
} from "./modules/dispatch/shadowfax.reconcile";
import { bumpOrderStatus } from "./modules/orders/orderStatus";
import { cancelOrderAsCustomer } from "./modules/orders/customerCancel";
import {
  setOrderWhatsappOptIn,
  whatsappOptInSchema,
} from "./modules/orders/whatsappOptIn";
import { isOrderOwnedByCanonicalUid } from "./modules/orders/orderOwnership";
import {
  createOrderRating,
  isAnonymousAuthUser,
} from "./modules/orders/orderRating";
import { createWalkInSchema } from "./modules/orders/createWalkIn";
import { handleCreateWalkIn } from "./modules/orders/createWalkInRoute";
import { walkInQuoteSchema } from "./modules/orders/walkInSchema";
import { handleWalkInQuote } from "./modules/orders/walkInQuoteRoute";
import { createCashOrderSchema } from "./modules/orders/createCashOrder";
import { handleCreateCashOrder } from "./modules/orders/createCashOrderRoute";
import { onlineDraftRouteSchema } from "./modules/orders/createOnlineDraft";
import { handleCreateOnlineDraft } from "./modules/orders/createOnlineDraftRoute";
import { expireAbandonedUnpaidOrders } from "./modules/orders/expireUnpaidOrders";
import { recoverStuckCaptureFulfilments } from "./modules/payments/captureRecovery";
import { sweepAwaitingCaptureOrders } from "./modules/payments/awaitingCaptureSweep";
import { bumpStatusErrorResponse } from "./modules/orders/bumpRouteErrors";
import { setStaffStoreStatus } from "./modules/stores/storeStatus";
import { operatingStatusErrorResponse } from "./modules/stores/storeStatusRouteErrors";
import { registerResolveStoreWriteRoute } from "./modules/stores/resolveStoreWriteRoute";
import { registerOutletLinkRoutes } from "./modules/stores/outletLinkRoutes";
import { registerRatingsReadRoute } from "./modules/ratings/ratingsReadRoute";
import { registerConsentRoutes } from "./modules/consent/consentRoutes";
import { registerFranchiseLeadRoutes } from "./modules/franchise/franchiseLeadRoute";
import { registerPhoneChangeRoutes } from "./modules/auth/phoneChangeRoute";
import {
  DateOfBirthError,
  setDateOfBirthForUser,
  setDateOfBirthSchema,
} from "./modules/auth/setDateOfBirth";
import {
  ERROR_REPORT_PATH,
  ERROR_REPORT_RATE_LIMIT_MAX,
  registerErrorReportRoute,
} from "./modules/ops/errorReportRoute";
import { getOwnerDeliveryOtp } from "./modules/orders/deliveryHandover.service";
import { DeliveryOtpError } from "./modules/orders/deliveryOtp";
import {
  createTicket,
  addTicketMessage,
  resolveTicket,
  resolveTicketNote,
  escalateTicket,
  // Retry-safe customer writes: the feedback route derives its document id the
  // same way the ticket service derives ticket/message ids.
  normalizeIdempotencyKey,
  deriveIdempotentDocId,
} from "./modules/tickets/tickets.service";
import { requireCallerBoundEvidence } from "./modules/tickets/evidenceUrls";
import { ticketErrorResponse } from "./modules/tickets/ticketRouteErrors";
import { checkTicketInactivityReminders } from "./modules/tickets/ticketReminder.scheduler";
import { deleteUserAccount } from "./modules/auth/accountDeletion";
import {
  inviteStaffMember,
  InviteStaffSchema,
} from "./modules/auth/staffInvite";
import {
  broadcastToDevices,
  BroadcastSchema,
} from "./modules/notifications/broadcast";
import { withSchedulerLock } from "./core/schedulerLock";
import { drainCouponObligationsScheduled } from "./modules/coupons/couponObligationWorker";
import { dispatchFCM, dispatchFCMWithReport } from "./modules/notifications/fcm.service";
import { sweepStaleAdmissionReceipts } from "./modules/notifications/triggers";
import { unregisterDeviceToken } from "./modules/notifications/unregisterToken";
import {
  areHttpDispatchDataKeysAllowed,
  authorizeHttpTopicPublish,
  filterReleasableTopics,
  filterSubscribableTopics,
  topicCallerFromClaims,
} from "./modules/notifications/topics";
import { resolveTopicCaller } from "./modules/notifications/topicCaller";
import { registerDeviceToken, httpResponseFor } from "./core/deviceTokenRegister";
import { authorizeDispatch } from "./modules/notifications/registry";
import {
  auditAdminDispatch,
  auditTopicDispatch,
  resolveDispatchTarget,
} from "./modules/notifications/sendGate";
import {
  DevicePrefsVersionConflict,
  getDevicePreferences,
  updateDevicePreferences,
} from "./modules/notifications/devicePrefs";
import {
  setUserCustomClaims,
  assignUserRole,
  revokeUserRole,
  setStaffActive,
  staffSuspensionSchema,
  migrateGuestAccount,
  verifyBonusEligibility,
  cleanupExpiredGuestSessionsWorker,
  onUserDeletedCleanup,
  retryPendingEvidenceErasuresWorker,
  resweepIncompleteErasuresWorker,
} from "./modules/auth";
import { adjustCustomerCoins } from "./modules/customers/customerCoins";
import { config, PAYOUT_SCHEDULER_CRON } from "./config/env";
import {
  assertScheduledRuntime,
  enforceProductionKeysOnce,
} from "./config/runtimeGuard";
import {
  validateBody,
  normalizeOrderType,
  createPaymentOrderSchema,
  verifyPaymentSchema,
  checkoutFeesSchema,
  refundSchema,
  disposeRefundSchema,
  listRefundsSchema,
  markCounterReturnSchema,
  recordCashReturnSchema,
  resolveDiscrepancySchema,
  pushOrderSchema,
  resolveKotAmbiguitySchema,
  syncMenuSchema,
  pushStockSchema,
  reportPosSyncDivergenceSchema,
  resolvePosSyncDivergenceSchema,
  petpoojaTestRunnerSchema,
  porterBookSchema,
  porterCancelSchema,
  porterQuoteSchema,
  dispatchQuoteSchema,
  dispatchBookSchema,
  dispatchRebookSchema,
  dispatchPorterManualSchema,
  dispatchCancelSchema,
  dispatchCancelConfirmSchema,
  verifyDeliveryOtpSchema,
  deliveryOtpSchema,
  manualDispatchSchema,
  orderBumpSchema,
  customerCancelSchema,
  orderRatingSchema,
  adjustCoinsSchema,
  createTicketSchema,
  ticketMessageSchema,
  supportFeedbackSchema,
  resolveTicketSchema,
  escalateTicketSchema,
  resolveNoteSchema,
  dispatchNotificationSchema,
  registerTokenSchema,
  unregisterTokenSchema,
  notificationInstallationIdSchema,
  updateNotificationPreferencesSchema,
  topicSubscriptionSchema,
  setClaimsSchema,
  assignRoleSchema,
  revokeRoleSchema,
  migrateGuestSchema,
  verifyBonusSchema,
  deleteAccountSchema,
  auditLegalHoldSchema,
  storeOperatingStatusSchema,
  settlementGenerateSchema,
  settlementListSchema,
  settlementCsvSchema,
  settlementMarkPaidSchema,
  settlementPayoutSchema,
  settlementResolveReferenceConflictSchema,
  petpoojaStatusSchema,
  settlementResolveCaptureSchema,
  settlementResolveNotCapturedSchema,
  settlementReconcileCaptureMonthSchema,
  settlementRetryCaptureRegenerationSchema,
  settlementReleaseStaleClaimSchema,
  petpoojaStockWebhookEnvelopeSchema,
  petpoojaMenuSyncWebhookEnvelopeSchema,
  petpoojaOrderWebhookEnvelopeSchema,
} from "./core/validation";

// ---------------------------------------------------------------------------
// Lazy module loaders (cold-start budget)
//
// A Cloud Functions cold start parses every module reachable from this file
// before the first request is served. Several stacks are needed by only a slice
// of the routes, so they are imported inside the handler / scheduler BODY —
// the same pattern `/config/app` already uses for `core/firebase` below.
//
//   • settlements  — `/settlements/*` (brand-only) + the monthly statement and
//                    capture-recovery schedulers,
//                    (`modules/settlements/exported` is the public surface and
//                    re-exports the service, including `assertBrand`),
//   • porter       — the retired-by-default Porter lane, the in-house manual
//                    dispatch and the delivery-OTP routes,
//   • dispatch     — the multi-provider router + provider webhooks
//                    (`/dispatch/*`), whose barrel binds all three adapters,
//   • petpooja testRunner — the debug-only sandbox relay.
//
// Registration is untouched: v2 `onSchedule` and `app.post` still run at module
// load, so the exported backend specification is identical. Only the module
// fetch is deferred to the first invocation of a function that actually needs
// it (Node caches it, so later invocations are free).
// ---------------------------------------------------------------------------
const loadSettlements = () => import("./modules/settlements/exported");
const loadSettlementRoutes = () => import("./modules/settlements/settlementRoutes");
const loadPayouts = () => import("./modules/payouts/exported");
const loadCaptureRecovery = () => import("./modules/payments/settlementCaptureRecovery");
const loadPorter = () => import("./modules/porter/porter.service");
const loadDispatch = () => import("./modules/dispatch");
const loadDispatchReadiness = () => import("./modules/dispatch/readiness");
const loadPetpoojaTestRunner = () => import("./modules/petpooja/testRunner");
const loadRetention = () => import("./modules/ops/retention");
const loadAgeRetention = () => import("./modules/ops/ageRetention");
const loadAuditArchive = () => import("./modules/ops/auditArchive");
const loadAuditLegalHold = () => import("./modules/ops/auditLegalHold");

// Live production-key enforcement.
//
// DELIBERATELY LAZY (runs on the first request, not at module import).
// Import-time enforcement made every `firebase deploy` fail: Firebase's
// deploy-time source analysis loads this module in a bare node process with no
// env injected, so `assertProductionKeys()` threw and the CLI reported
// "User code failed to load. Cannot determine backend specification. Timeout
// after 10000" — no backend could ever ship. The fail-closed guarantee is
// unchanged: a booted process refuses to serve while production keys are
// missing — and because the flag flips only after a PASSING check, it keeps
// refusing on every later request too (in dev the check is a no-op by design).
// The once-only boot assertion lives in config/runtimeGuard.ts so HTTP AND
// every onSchedule handler share the same gate (an ambiguous env must never
// reach a mock branch through a scheduler).

// Rate limiting middleware
// F4: provider webhooks arrive from shared egress IPs and monitors poll
// /health from one IP — a single global budget 429s them during lunch rush.
// Webhook + health paths skip the general limiter; webhooks instead get
// their own, looser budget (`webhookLimiter` below), and /health is public
// by design. The bootstrap config route takes the general budget.
//
// H4 (2026-12-02): skipping the general limiter left every inbound webhook
// UNBOUNDED. HMAC verification and event-id dedup refuse FORGED events; they do
// nothing about a flood of well-formed ones from one address, and each accepted
// delivery can write an audit row and read the datastore. Webhooks therefore get
// their own, looser budget, keyed on the provider's egress ADDRESS (a provider
// never presents a Firebase ID token), and evaluated before any webhook handler
// runs.
//
// ONE predicate now decides what a webhook path IS, and BOTH limiters use it
// (Muse review, findings 1 and 2):
//   • Express routes are slash- and case-INSENSITIVE by default, so
//     `/payments/webhook/` and `/PAYMENTS/WEBHOOK` reach the same handler as
//     `/payments/webhook`. An exact-match general skip let those variants fall
//     into the customer/staff 100-budget (a webhook-shaped URL could starve
//     real callers), while `/dispatch/webhooks/borzo/` was counted by BOTH
//     limiters. Normalization below makes every variant one identity.
//   • The BARE prefix `/dispatch/webhooks/` is a 404, not a webhook: the
//     normalizer strips the trailing slash, so it no longer spends the webhook
//     budget, while any REAL subpath under the prefix is webhook-scoped in both
//     limiters automatically (no frozen list to keep in sync with new routes).
//   • The same reasoning applies to `/health/` and `/CONFIG/APP`.

/** Lower-cased, trailing-slash-stripped form of a request path. `/` is kept. */
function normalizedPath(path: string): string {
  const lower = path.toLowerCase();
  return lower.length > 1 ? lower.replace(/\/+$/, "") : lower;
}

/** Inbound provider callbacks that own a webhook-scoped budget. */
const WEBHOOK_ENDPOINT_PATHS: ReadonlySet<string> = new Set(
  [
    "/payments/webhook",
    "/payouts/webhook",
    "/porter/webhook",
    "/petpooja/webhook",
    "/petpooja/stockWebhook",
    "/petpooja/menu-sync",
  ].map(normalizedPath)
);
/**
 * Every provider callback under this prefix counts as a webhook (nothing else
 * lives there). Kept with its trailing slash on purpose: a normalized path never
 * ends in `/`, so the bare prefix itself does not match — only real subpaths do.
 */
const DISPATCH_WEBHOOK_PATH_PREFIX = "/dispatch/webhooks/";
/**
 * Paths that must pass NEITHER limiter: public by design (see F4 above).
 * Only /health stays exempt (monitors poll it from one IP); the bootstrap
 * config route is throttled by the general limiter like any other route.
 */
const PUBLIC_RATE_LIMIT_EXEMPT_PATHS: ReadonlySet<string> = new Set(
  ["/health"].map(normalizedPath)
);
const NORMALIZED_ERROR_REPORT_PATH = normalizedPath(ERROR_REPORT_PATH);

/** True for the unauthenticated browser-error beacon endpoint. */
function isErrorReportPath(path: string): boolean {
  return normalizedPath(path) === NORMALIZED_ERROR_REPORT_PATH;
}

/** 15 minutes, shared by both budgets so their windows cannot drift apart. */
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
/** General budget: customer + staff routes. */
const GENERAL_RATE_LIMIT_MAX = 100;
/**
 * Webhook budget: one provider egress IP (Razorpay, Petpooja, Borzo/Shadowfax
 * all publish from shared addresses) must survive a lunch-rush redelivery storm
 * while still being a hard ceiling on the work one address can ask for. 600 per
 * 15 minutes ≈ 6x the general budget, i.e. comfortably above observed provider
 * burst rates and far below "unbounded".
 */
const WEBHOOK_RATE_LIMIT_MAX = 600;

/**
 * The IP half of a caller's identity: one trusted hop (Cloud Run's front end).
 * It appends the real client as the RIGHTMOST X-Forwarded-For entry, so a
 * client-sent leading entry cannot spoof identity; `true` would trust any chain.
 *
 * This is the WHOLE identity for the webhook budget (providers publish from
 * shared egress addresses and never present a Firebase ID token) and the
 * fallback for anonymous callers on every other budget — one helper, so the
 * address part can never be computed two different ways.
 */
function rateLimitIpKey(req: Request): string {
  return ipKeyGenerator(
    resolveClientAddress(req.headers["x-forwarded-for"], req.socket?.remoteAddress)
  );
}

/**
 * The identity a general/route budget counts against.
 *
 * An IP is a poor bucket: a carrier NAT, a campus or an office puts an unbounded
 * number of real people behind one address, so one of them can spend everyone
 * else's budget. A VERIFIED uid is per-person, so authenticated callers are
 * keyed on `uid:<uid>` and anonymous callers keep the rightmost-XFF address.
 *
 * The uid is never taken from the token text: `resolveRateLimitIdentity` below
 * verifies the token with the Admin SDK before stamping it, so a caller cannot
 * mint a fresh bucket without a token Firebase signs, and cannot claim someone
 * else's.
 *
 * HONEST LIMIT — this is a burst damper, not a global quota. The counters live
 * in this instance's memory and the API runs with `maxInstances: 20`, so the
 * effective ceiling per window is up to 20x the numbers in this file (20 x 100
 * for one anonymous address, 20 x 100 for one uid whose traffic spreads across
 * instances). Nothing here pretends otherwise, and no external counter store is
 * added for it: a real global budget needs Redis/Firestore-backed counters and
 * would put a network hop on every request.
 */
function rateLimitClientKey(req: Request): string {
  const authedReq = req as AuthenticatedRequest & { rateLimitUid?: string };
  const uid = authedReq.user?.uid || authedReq.rateLimitUid;
  if (typeof uid === "string" && uid) return `uid:${uid}`;
  return rateLimitIpKey(req);
}

/**
 * Resolves the caller's uid ONCE, ahead of the limiter, so the key generator can
 * see it (the limiter runs before any route's auth middleware, so `req.user`
 * does not exist yet).
 *
 * Ordering matters: this is mounted AFTER the App Check guard, so a request App
 * Check already refused never triggers token verification. The cost that
 * remains is one extra LOCAL signature check per authenticated request
 * (`checkRevoked = false`, no network round trip); `requireAuth` still performs
 * the authoritative, revocation-checking verification downstream and remains
 * the only thing that decides access.
 *
 * Verification matches `optionalAuth`: signature check with
 * `checkRevoked = false`. A missing or unverifiable token simply leaves the
 * caller on the IP key — this middleware can never reject a request or influence
 * an auth decision; it only names the bucket. Skipped for exactly the paths the
 * general limiter skips, so provider webhooks keep their egress-IP identity and
 * /health pays nothing.
 */
async function resolveRateLimitIdentity(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  if (
    isWebhookRateLimitedPath(req.path) ||
    isPublicRateLimitExempt(req.path) ||
    isErrorReportPath(req.path)
  ) {
    next();
    return;
  }
  // W6-R5-F4: parse the bearer with the SAME helper the auth middlewares use
  // (`parseBearerToken`, `/^Bearer\s+(\S+)\s*$/i`). The old exact-case
  // `header.startsWith("Bearer ")` silently ignored `bearer <token>` — a form
  // `optionalAuthWithRevocationCheck` accepts — so that caller was budgeted as
  // anonymous on the IP key while auth served them as themselves. Case and
  // surrounding whitespace can never move one caller into a different bucket.
  const token = parseBearerToken(req.headers.authorization);
  if (token) {
    try {
      // Deferred import: `core/firebase` is already in the graph through
      // core/middleware, so this costs a resolved promise after the first call.
      const { auth } = await import("./core/firebase");
      const decoded = await auth.verifyIdToken(token, false);
      if (decoded?.uid) {
        (req as AuthenticatedRequest & { rateLimitUid?: string }).rateLimitUid = decoded.uid;
      }
    } catch {
      // Unverifiable token: anonymous for budgeting purposes. Auth still
      // decides, and still answers 401 exactly as before.
    }
  }
  next();
}

/** True for a path the webhook budget applies to. Shared by BOTH limiters. */
function isWebhookRateLimitedPath(path: string): boolean {
  const p = normalizedPath(path);
  return WEBHOOK_ENDPOINT_PATHS.has(p) || p.startsWith(DISPATCH_WEBHOOK_PATH_PREFIX);
}

/** True for a path exempt from BOTH budgets (public by design). */
function isPublicRateLimitExempt(path: string): boolean {
  return PUBLIC_RATE_LIMIT_EXEMPT_PATHS.has(normalizedPath(path));
}

const limiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  // 100 per window per caller identity: `uid:<uid>` when the request carries a
  // verifiable token (resolveRateLimitIdentity stamps it), else the rightmost
  // XFF address. See rateLimitClientKey for the per-instance multiplier.
  max: GENERAL_RATE_LIMIT_MAX,
  message: { error: "Too many requests, please try again later", code: "RATE_LIMITED" },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitClientKey,
  // The standardized Forwarded header is not parsed by Express; this app never
  // reads it, so silence the library's advisory for it only.
  validate: { forwardedHeader: false },
  // Derived from the SAME predicate the webhook budget uses, never a frozen
  // string list: a slash/case variant routes to the webhook handler and must
  // therefore leave the general budget alone, and a new
  // `/dispatch/webhooks/<provider>` route is exempt here the day it exists.
  skip: (req) =>
    isWebhookRateLimitedPath(req.path) ||
    isPublicRateLimitExempt(req.path) ||
    isErrorReportPath(req.path),
});

/**
 * Webhook-scoped budget. A SEPARATE limiter on purpose: its own store, its own
 * counter. A provider's shared egress IP (or a flood against it) therefore can
 * never exhaust the 100/15-min budget that staff and customer routes depend on,
 * and a customer burst can never 429 a genuine delivery.
 *
 * Runs before body parsing and before every webhook handler, so a refused
 * delivery costs no parser work, no HMAC verification, no datastore read and no
 * audit row: the audit trail can only grow by (at most) one row per accepted
 * delivery in the window, which is what bounds it.
 *
 * NOT a replacement for webhook AUTH: a request that passes here is still
 * unverified — the HMAC/shape checks downstream remain the only trust decision.
 */
const webhookLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: WEBHOOK_RATE_LIMIT_MAX,
  message: {
    error: "Too many webhook deliveries from this IP, please retry later",
    code: "WEBHOOK_RATE_LIMITED",
  },
  standardHeaders: true,
  legacyHeaders: false,
  // Providers never present a Firebase ID token, so the webhook budget stays
  // keyed on the provider's egress ADDRESS — the identity that actually matters
  // for a shared callback origin, and deliberately not the uid-aware key.
  keyGenerator: rateLimitIpKey,
  validate: { forwardedHeader: false },
  // Only webhook paths are counted here; every other route is the general
  // limiter's job (and /health is exempt from both).
  skip: (req) => !isWebhookRateLimitedPath(req.path),
});

/**
 * S2 — a much smaller budget for the routes that are either EXPENSIVE or
 * GUESSABLE. The general 100/15-min budget is far too generous for a 4-digit
 * delivery code (10,000 candidates) or for a route that reads a catalogue and
 * may call a courier provider.
 */
const ROUTE_RATE_LIMIT_MAX = 20;

/**
 * Coarse per-IP ceiling in front of the uid-keyed OTP limiters (100/15 min).
 *
 * Two-tier rationale on `/orders/verifyDeliveryOtp`:
 * - Tier 1 (`otpIpLimiter`, in-memory, 100/15 min keyed `otp:ip:<ip>`): caps
 *   cross-account request volume from one source IP BEFORE the uid-keyed OTP
 *   limiters, `globalOtpGate` (`rate_limits` Firestore writes), and
 *   `requireRole` (`admins/{uid}` / `users/{uid}` reads). Without this tier,
 *   an attacker rotating accounts gets 20 fresh attempts per account and
 *   causes unbounded `users/{uid}` read amplification. 100/15 min leaves ample
 *   headroom for legitimate multi-staff branch NATs.
 * - Tier 2 (`otpAttemptLimiter` + `globalOtpGate`, 20/15 min keyed
 *   `otp:uid:<uid>`): enforces the strict per-account OTP attempt cap across
 *   instances so one non-staff account behind a shared NAT cannot starve staff
 *   at the same IP, and one account cannot bypass its 20-attempt cap across IPs.
 * - Trade-off: Tier 1 runs before `requireAuth`/`requireRole`, so the role is
 *   unknown and the budget cannot be role-aware. A same-IP flood CAN therefore
 *   429 legitimate staff behind the same NAT once 100 requests land in the
 *   15-minute window; Tier 2 limits a single account's share, but the shared
 *   IP budget still recovers only when the window resets.
 */
const OTP_IP_RATE_LIMIT_MAX = 100;
const otpIpLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: OTP_IP_RATE_LIMIT_MAX,
  message: {
    error: "Too many delivery-code attempts from this address, please try again later",
    code: "OTP_RATE_LIMITED",
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `otp:ip:${rateLimitIpKey(req)}`,
  validate: { forwardedHeader: false },
});

/**
 * Delivery-OTP attempts: 20 per 15 minutes per caller identity (`otp:uid:<uid>`
 * when authenticated — `requireAuth` runs first — else `otp:<ip>`).
 *
 * Keyed on the caller uid (not shared NAT IP and deliberately NOT on the body's
 * `orderId`) so a non-staff account behind a shared NAT cannot burn the OTP
 * budget that staff at the same address need, and one caller cannot reset the
 * budget with fresh random order ids.
 *
 * Per-ORDER protection is the service's own lockout
 * (`orders/{id}.deliveryOtpAttempts` / `deliveryOtpLockedUntil`, proven by
 * tests/orders.delivery-handover.test.ts). That is authoritative: it lives with
 * the order, survives an IP change and cannot be reset from the wire. This
 * limiter is only the coarse damper in front of that work.
 */
const otpAttemptLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: ROUTE_RATE_LIMIT_MAX,
  message: {
    error: "Too many delivery-code attempts from this address, please try again later",
    code: "OTP_RATE_LIMITED",
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `otp:${rateLimitClientKey(req)}`,
  validate: { forwardedHeader: false },
});

/**
 * Quote surfaces: 20 per 15 minutes per (identity, route).
 *
 * The normalized path is part of the key, so the three quote routes never share
 * a counter: a customer refreshing a coupon preview cannot 429 the dispatch
 * quote that is trying to book their rider. Evaluated BEFORE validation, so a
 * flood of malformed bodies is throttled instead of being re-priced for free.
 */
const quoteRateLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: ROUTE_RATE_LIMIT_MAX,
  message: { error: "Too many quote requests, please try again later", code: "QUOTE_RATE_LIMITED" },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) =>
    `quote:${normalizedPath(req.path)}:${rateLimitClientKey(req)}`,
  validate: { forwardedHeader: false },
});

/**
 * Public offers list (`GET /coupons/available`): 30 per minute per caller
 * identity, on top of the app-wide general budget.
 *
 * W10-R5-F3: this route is anonymously callable and each accepted call reads a
 * page of the `coupons` collection (plus per-coupon usage counters), so the
 * general 100/15min budget alone allowed one address to ask for a very large
 * number of document reads. 30/minute is far above a real offers screen (it
 * refreshes on open, not on a timer) and throttles a scrape loop; the caller is
 * answered 429 with `RATE_LIMITED`, which the customer app treats as retryable
 * (`offersService.list`). Keyed exactly like the other route budgets
 * (`rateLimitClientKey`: uid when authenticated, else the trusted client
 * address), so a shared-NAT customer cannot be starved by one abuser and an
 * attacker cannot rotate accounts to escape the per-address bucket.
 */
const COUPON_AVAILABLE_WINDOW_MS = 60_000;
const COUPON_AVAILABLE_MAX = 30;
const couponAvailableLimiter = rateLimit({
  windowMs: COUPON_AVAILABLE_WINDOW_MS,
  max: COUPON_AVAILABLE_MAX,
  message: { error: "Too many coupon requests, please try again later", code: "RATE_LIMITED" },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `coupons-available:${rateLimitClientKey(req)}`,
  validate: { forwardedHeader: false },
});

/**
 * Route-specific budgets for privileged/expensive HTTP routes: 20 per 15 min
 * per caller identity (`uid:<uid>` when authenticated, else rightmost-XFF IP),
 * on top of the app-wide general budget. Each limiter has its own in-memory
 * store AND includes the normalized path in the key, so routes never share a
 * counter. Standard `RATE_LIMITED` 429 body, matching the quote/OTP lanes.
 */
function routeRateLimiter(
  name: string,
  message = "Too many requests for this action, please try again later"
) {
  return rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    max: ROUTE_RATE_LIMIT_MAX,
    message: { error: message, code: "RATE_LIMITED" },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) =>
      `${name}:${normalizedPath(req.path)}:${rateLimitClientKey(req)}`,
    validate: { forwardedHeader: false },
  });
}

const ticketMessageLimiter = routeRateLimiter("tickets-message");
const ticketCreateLimiter = routeRateLimiter("tickets-create");
const recheckPaymentLimiter = routeRateLimiter("payments-recheck", "Too many payment status checks, please try again");
const orderWhatsappOptInLimiter = routeRateLimiter(
  "orders-whatsapp-optin",
  "Too many WhatsApp preference updates, please try again later"
);
const notificationsDispatchLimiter = routeRateLimiter("notifications-dispatch");
const notificationsBroadcastLimiter = routeRateLimiter("notifications-broadcast");
const staffInviteLimiter = routeRateLimiter("staff-invite");
const authAssignRoleLimiter = routeRateLimiter("auth-assign-role");
const authSetClaimsLimiter = routeRateLimiter("auth-set-claims");
const authPhoneChangeLimiter = routeRateLimiter(
  "auth-phone-change",
  "Too many phone change attempts, please try again later"
);
const authDateOfBirthLimiter = routeRateLimiter(
  "auth-date-of-birth",
  "Too many date of birth update attempts, please try again later"
);
const couponListLimiter = routeRateLimiter("coupons-list", "Too many coupon requests, please try again later");
const couponUsageLimiter = routeRateLimiter("coupons-usage", "Too many coupon requests, please try again later");
// Privileged coupon writes: same 20 / 15 min budget as peer route mutations.
const couponMutateLimiter = routeRateLimiter("coupons-mutate", "Too many coupon requests, please try again later");

const errorReportLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: ERROR_REPORT_RATE_LIMIT_MAX,
  message: {
    error: "Too many error reports, please try again later",
    code: "RATE_LIMITED",
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => `error-report:${rateLimitIpKey(req)}`,
  validate: { forwardedHeader: false },
  skip: (req) => !isErrorReportPath(req.path),
});

/**
 * Typed service refusals keep their authored 4xx/503 status; anything else
 * stays the route's fail-closed 500 (opaque via respondRouteError).
 */
function preserveTypedServiceStatus(err: unknown, fallback: number): number {
  const raw = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw >= 400 && raw < 500) return raw;
    if (raw === 503) return raw;
  }
  return fallback;
}

/**
 * Typed 400 refusals from the device-token seams keep their machine code
 * without echoing raw service text. Invalid identity is not a token-shape
 * failure, so it gets its own generic wording.
 */
function tokenRouteValidationBody(err: any): { error: string; code?: string } {
  const code = typeof err?.code === "string" && err.code ? err.code : undefined;
  const invalidUid = code === "REGISTER_INVALID_UID" || code === "UNREGISTER_INVALID_UID";
  return {
    error: invalidUid ? "Invalid account identity" : "valid token is required",
    ...(code ? { code } : {}),
  };
}

/**
 * Global second gate for the strict lanes. Runs AFTER the in-memory limiter
 * admitted the request (it is mounted after `otpAttemptLimiter` /
 * `quoteRateLimiter` in the route chain), so the per-instance damper still
 * absorbs the burst first and only admitted traffic pays the Firestore
 * transaction. The keys here MUST stay byte-identical to the in-memory keys
 * above: both gates count the same bucket, one per instance, one global.
 *
 * The window constant is imported from the store module (same 15 minutes)
 * while the budget stays ROUTE_RATE_LIMIT_MAX, so the two gates can never
 * drift apart silently — a budget change in one file without the other breaks
 * the route tests that pin both.
 */
type StrictRateLimitLane = "otp" | "quote";
const GLOBAL_RATE_LIMIT_SNAPSHOT_PREFIX = "global-rate-limit-unavailable";
const OPS_ALERT_STATE_COLLECTION = "ops_alert_state";
const GLOBAL_RATE_LIMIT_ALERT_DOC_PREFIX = "rate-limit-";
// Per-instance fallback dedup windows used ONLY when the durable claim in
// `ops_alert_state/{rate-limit-<lane>}` itself fails. Reset when a global gate
// transaction succeeds again.
const globalRateLimitLastAlertAt: Record<StrictRateLimitLane, number> = {
  otp: 0,
  quote: 0,
};
const globalRateLimitLastClaimFailLogAt: Record<StrictRateLimitLane, number> = {
  otp: 0,
  quote: 0,
};

function strictRateLimitKey(req: Request, lane: StrictRateLimitLane): string {
  if (lane === "otp") return `otp:${rateLimitClientKey(req)}`;
  return `quote:${normalizedPath(req.path)}:${rateLimitClientKey(req)}`;
}

async function claimGlobalRateLimitAlertWindow(
  lane: StrictRateLimitLane,
  now: number
): Promise<{ won: boolean; durable: boolean; claimErrorCode?: string }> {
  try {
    const { db } = await import("./core/firebase");
    if (typeof db?.runTransaction !== "function") {
      const won = now - globalRateLimitLastAlertAt[lane] >= GLOBAL_RATE_LIMIT_WINDOW_MS;
      if (won) globalRateLimitLastAlertAt[lane] = now;
      return { won, durable: false, claimErrorCode: "transaction_unavailable" };
    }
    const alertRef = db
      .collection(OPS_ALERT_STATE_COLLECTION)
      .doc(`${GLOBAL_RATE_LIMIT_ALERT_DOC_PREFIX}${lane}`);
    const won = await db.runTransaction(
      async (tx: any) => {
        const snap = await tx.get(alertRef);
        const prev = snap?.exists
          ? (snap.data() as { lastAlertWindowStartMs?: unknown } | undefined)?.lastAlertWindowStartMs
          : undefined;
        if (
          typeof prev === "number" &&
          Number.isFinite(prev) &&
          now - prev < GLOBAL_RATE_LIMIT_WINDOW_MS
        ) {
          return false;
        }
        await tx.set(alertRef, {
          lastAlertWindowStartMs: now,
          lane,
          updatedAtMs: now,
        });
        return true;
      },
      { maxAttempts: GLOBAL_RATE_LIMIT_TX_MAX_ATTEMPTS }
    );
    if (won) {
      globalRateLimitLastAlertAt[lane] = now;
    }
    return { won, durable: true };
  } catch (claimErr: unknown) {
    const claimErrorCode = String((claimErr as { code?: unknown })?.code ?? "unknown");
    const won = now - globalRateLimitLastAlertAt[lane] >= GLOBAL_RATE_LIMIT_WINDOW_MS;
    if (won) {
      globalRateLimitLastAlertAt[lane] = now;
    }
    return { won, durable: false, claimErrorCode };
  }
}

function globalStrictRateLimit(lane: StrictRateLimitLane) {
  const code = lane === "otp" ? "OTP_RATE_LIMITED" : "QUOTE_RATE_LIMITED";
  const message =
    lane === "otp"
      ? "Too many delivery-code attempts from this address, please try again later"
      : "Too many quote requests, please try again later";
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    let verdict: { allowed: boolean; remaining: number; retryAfterMs: number };
    try {
      verdict = await consumeGlobalRateLimit({
        key: strictRateLimitKey(req, lane),
        limit: ROUTE_RATE_LIMIT_MAX,
        windowMs: GLOBAL_RATE_LIMIT_WINDOW_MS,
      });
      globalRateLimitLastAlertAt[lane] = 0;
      globalRateLimitLastClaimFailLogAt[lane] = 0;
    } catch (err: unknown) {
      // Fail OPEN on a datastore blip: the in-memory limiter already admitted
      // this request, and refusing it on a Firestore error would turn a
      // counter outage into a customer outage. Claim once per window durably in
      // `ops_alert_state/{rate-limit-<lane>}` so 20 instances page once per
      // window instead of 20x; log error for the winner, warn after.
      const firestoreCode = String((err as { code?: unknown })?.code ?? "unknown");
      const now = Date.now();
      const logMessage =
        `[RateLimit] global ${lane} gate unavailable, falling back to the in-memory decision (firestore code: ${firestoreCode})`;
      const claim = await claimGlobalRateLimitAlertWindow(lane, now);
      if (
        !claim.durable &&
        now - globalRateLimitLastClaimFailLogAt[lane] >= GLOBAL_RATE_LIMIT_WINDOW_MS
      ) {
        globalRateLimitLastClaimFailLogAt[lane] = now;
        console.warn(
          `[RateLimit] durable alert-claim failed for ${lane} (code: ${claim.claimErrorCode ?? "unknown"}), falling back to per-instance dedup`
        );
      }
      if (claim.won) {
        console.error(logMessage);
        try {
          const { captureErrorSnapshot } = await import("./core/errors");
          await captureErrorSnapshot(
            {
              source: "system",
              severity: "high",
              message:
                `Global ${lane} rate-limit store unavailable ` +
                `(firestore code: ${firestoreCode}); fell back to the per-instance limiter`,
              context: { lane, firestoreCode },
            },
            { snapshotId: `${GLOBAL_RATE_LIMIT_SNAPSHOT_PREFIX}-${lane}` }
          );
        } catch {
          // The snapshot must never break the admitted request.
        }
      } else {
        console.warn(logMessage);
      }
      next();
      return;
    }
    if (!verdict.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))));
      res.status(429).json({ error: message, code });
      return;
    }
    next();
  };
}

// Second gates: mounted after the in-memory limiter on exactly the four
// strict routes below, nowhere else.
const globalOtpGate = globalStrictRateLimit("otp");
const globalQuoteGate = globalStrictRateLimit("quote");

// Exported for behavioural route tests (they drive the real middleware chain
// with stubbed services instead of pinning handler source text).
export const app = express();
app.set("trust proxy", 1);

// S7 — baseline transport hardening, first in the chain so EVERY outcome
// (including a 503 fail-closed, a 404 and an error) carries it:
//   • `x-powered-by` advertises the runtime and version for no benefit;
//   • `nosniff` stops a browser from re-interpreting a JSON body as HTML/script;
//   • `no-referrer` keeps order ids and tokens out of a third party's Referer;
//   • HSTS is ignored over plain HTTP (so dev/localhost are unaffected) and
//     pins HTTPS once a browser has seen it from Cloud Run's TLS front end.
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  next();
});

/**
 * S6 — nothing on this API is publicly cacheable except the two bootstrap
 * endpoints. A user-specific body (preferences, coupons, statements, order
 * state) sitting in a browser cache or an intermediary's is a cross-account
 * disclosure on a shared device, and this API has no cacheable public content.
 *
 * Both bootstrap paths are public and identical for every caller, but cache
 * policy is its own predicate: /config/app is rate-limited (general budget)
 * yet still cacheable, so the two policies never get merged by mistake.
 */
const PUBLIC_CACHEABLE_PATHS: ReadonlySet<string> = new Set(
  ["/health", "/config/app"].map(normalizedPath)
);
function isPublicCacheablePath(path: string): boolean {
  return PUBLIC_CACHEABLE_PATHS.has(normalizedPath(path));
}
app.use((req, res, next) => {
  if (!isPublicCacheablePath(req.path)) {
    res.setHeader("Cache-Control", "no-store, private");
  }
  next();
});

// Fail-closed production-key guard (see enforceProductionKeysOnce above): the
// first request through this process boots the assert, so a misconfigured
// production deploy refuses to serve instead of silently running in mock mode.
// Moved below the CORS layer and the Petpooja-only gate (W6-R5-F3): its 503 is
// then readable by a browser caller too, and the Petpooja-only profile keeps
// answering with its own typed refusal instead of this generic one.
const productionKeyGuard = (req: Request, res: Response, next: NextFunction): void => {
  try {
    enforceProductionKeysOnce();
    next();
  } catch {
    // Static body only: the boot-guard message names missing secrets and the
    // config posture, which an unauthenticated caller must never learn.
    res.status(503).json({ error: "Service unavailable" });
  }
};

// CORS allowlist and origin decision live in core/cors.ts (exact-match only;
// no wildcard, no regex, no plain-http dev origin in production) so the policy
// is unit-tested without booting this app.
app.use(
  cors({
    origin: (origin, callback) => {
      // A rejected origin is answered 403 (the Error carries the status), not
      // the 500 a nameless callback error used to produce.
      const err = corsOriginError(origin);
      if (err) callback(err);
      else callback(null, true);
    },
    credentials: true,
    // Browsers cannot read a non-safelisted header cross-origin unless it is
    // explicitly exposed. The verify route's 202 Retry-After contract was
    // invisible to every web/Capacitor client without this.
    exposedHeaders: ["Retry-After"],
  })
);

/**
 * Petpooja-only production profile: serve the vendor bridge and health, and
 * refuse every payment/order/customer route. This is what lets the POS bridge
 * go live before Razorpay KYC without exposing half-configured payments.
 *
 * W6-R5-F3 — mounted AFTER the security-header and CORS middlewares, not before
 * them. The refusal is the outcome a BROWSER caller most needs to be able to
 * read: ahead of those middlewares the 503 carried neither `nosniff` nor
 * `Access-Control-Allow-Origin`, so the web/partner apps saw an opaque
 * CORS/network failure instead of the typed `PETPOOJA_ONLY` body, and the S7
 * "every outcome carries the headers" claim was false for exactly this
 * response. Preflights are now answered by the CORS layer instead of being
 * refused as if they were API calls.
 *
 * What has NOT changed: every path other than `/health` and `/petpooja/*` is
 * still refused here, before App Check, the rate limits, auth and every route
 * handler, so this profile still exposes only the vendor bridge. The allowed
 * paths keep flowing through the identical downstream chain as before.
 */
if (process.env.PETPOOJA_ONLY === "true") {
  app.use((req, res, next) => {
    const path = normalizedPath(req.path);
    if (path === "/health" || path.startsWith("/petpooja/")) {
      next();
      return;
    }
    res.status(503).json({
      error: "This deployment serves only the Petpooja bridge.",
      code: "PETPOOJA_ONLY",
    });
  });
}

// The boot guard itself runs here, after the gates whose responses must stay
// readable/typed (see its declaration above).
app.use(productionKeyGuard);

// App Check attestation on app-originated routes only (monitor by default,
// enforced with APP_CHECK_ENFORCEMENT=true). Webhooks and /health are
// third-party/public and intentionally excluded.
//
// A path may only be enrolled here if EVERY client that calls it actually
// sends `X-Firebase-AppCheck`; otherwise enforcement returns 403 before auth
// and breaks the flow. The customer routes in this list (`/checkout/fees`,
// `/orders/deliveryOtp`) attach the token through
// `buildCheckoutFeesHeaders()` in the customer app.
//
// SEC-11 (A3 finding 4): `/notifications/registerToken`,
// `/notifications/unregisterToken` and `/notifications/preferences` were
// once de-enrolled while the customer client sent only a bearer token.
// They are ENROLLED now: customer `notificationsService` sends
// `X-Firebase-AppCheck` on all three fetches (GET+POST preferences,
// registerToken, unregisterToken), and the Partner `apiRequest` helper also
// attaches it. `tests/appcheck.enrollment.test.ts` pins both the enrolled
// list and the client headers so a route is never ahead of its client.
//
// DELIBERATELY NOT ENROLLED: `/orders/customerCancel` (F24). Its client
// (`ordersService.cancelOrder`) posts through `httpClient`, and `authSetup`
// now attaches App Check on httpClient calls too, but this path stays OUT
// under the existing pins in `tests/orders.customer-cancel-route.test.ts`
// and `tests/orders.appcheck-enrolment.test.ts` (both pin 401-without-token
// under APP_CHECK_ENFORCEMENT=true and require this exclusion comment).
// Enrol it only together with updating those two pins.
//
// `/orders/rate` (customer order ratings) is ENROLLED: its only client
// (`ordersService.submitRating`) posts via `httpClient` to the Functions
// base origin, and `authSetup`'s request interceptor attaches
// X-Firebase-AppCheck there.
//
// The server-only `/refunds/list` read is called by the Partner console
// through `partnerFunctionsApi`, which attaches the header on every request,
// but the route is still not enrolled here: enrolment is a separate deliberate
// change and `tests/appcheck.enrollment.test.ts` currently pins it OUT. Enrol
// it in the same commit that updates that pin.
// `/refunds/recordCashReturn` (delivered-COD cash hand-back) stays OUT for the
// identical reason: no shipped client calls it yet. Enrol it in the same
// commit that adds that client through `partnerFunctionsApi`.
app.use(
  [
    "/payments/createPaymentOrder",
    "/payments/verifyPayment",
    "/payments/recheckPayment",
    "/checkout/fees",
    "/payments/refund",
    "/refunds/dispose",
    // Counter-UPI till return is a money route (partnerFunctionsApi attaches
    // the header on every call), so it must not be left behind when enforcement
    // is switched on.
    "/refunds/markCounterReturn",
    "/discrepancies/resolve",
    "/staff/invite",
    "/notifications/broadcast",
    "/petpooja/syncMenu",
    "/petpooja/pushOrder",
    "/petpooja/resolveKot",
    "/petpooja/pushStock",
    "/porter/quote",
    "/porter/book",
    "/porter/rebook",
    "/porter/cancel",
    "/dispatch/quote",
    "/dispatch/book",
    "/dispatch/rebook",
    "/dispatch/porter-manual",
    "/dispatch/cancel",
    "/dispatch/cancel/confirm",
    "/orders/createWalkIn",
    "/orders/walkInQuote",
    "/orders/createCashOrder",
    "/orders/createOnlineDraft",
    "/orders/bumpStatus",
    "/orders/verifyDeliveryOtp",
    "/orders/manualDispatch",
    // Staff open/close (owner rule C): the client sends X-Firebase-AppCheck via
    // partnerFunctionsApi, and this route writes the customer storefront gate.
    "/stores/setOperatingStatus",
    // Read-only owner endpoint; its client (`retrieveDeliveryCode`) already
    // sends X-Firebase-AppCheck via buildCheckoutFeesHeaders().
    "/orders/deliveryOtp",
    // Customer rating posts via httpClient (authSetup attaches the header).
    "/orders/rate",
    // Customer WhatsApp opt-in posts via httpClient (authSetup attaches the header).
    "/orders/whatsappOptIn",
    "/tickets/create",
    "/tickets/message",
    "/tickets/resolve",
    "/tickets/resolveNote",
    "/tickets/escalate",
    "/support/feedback",
    "/franchise/leads",
    "/notifications/dispatch",
    "/notifications/subscribe",
    "/notifications/unsubscribe",
    // Customer notificationsService now attaches X-Firebase-AppCheck on all
    // three calls (and Partner apiRequest already does on token routes).
    "/notifications/registerToken",
    "/notifications/unregisterToken",
    "/notifications/preferences",
    "/auth/setClaims",
    "/auth/assignRole",
    "/auth/revokeRole",
    // F06: server-owned staff suspension ("Suspend" is no longer a client write).
    "/auth/suspendStaff",
    "/auth/migrateGuest",
    "/auth/verifyBonusEligibility",
    "/auth/deleteAccount",
    "/auth/phoneChange/request",
    "/auth/phoneChange/confirm",
    "/auth/dateOfBirth",
    // Franchise settlement routes: the only client is the Partner app's
    // partnerFunctionsApi, which attaches X-Firebase-AppCheck on every call.
    "/settlements/generate",
    "/settlements/list",
    "/settlements/csv",
    "/settlements/markPaid",
    "/settlements/resolveReferenceConflict",
    // Capture-resolution siblings: same brand-only partner client, same money
    // surface. Enrolling them together prevents a future enforcement flip from
    // leaving a settlement correction unprotected.
    "/settlements/captureIssues",
    "/settlements/resolveCapture",
    "/settlements/resolveNotCaptured",
    "/settlements/reconcileCaptureMonth",
    "/settlements/retryCaptureRegeneration",
    // RazorpayX franchise payouts: same brand-only partner client, same money surface.
    "/settlements/payout",
    "/settlements/payoutStatus",
    "/settlements/payout/releaseStaleClaim",
    // Privileged Partner & coupon endpoints (M8): all Partner callers attach
    // X-Firebase-AppCheck via partnerFunctionsApi and Customer coupon callers
    // attach it via offersService. Enforced only when APP_CHECK_ENFORCEMENT=true.
    "/branches/bankDetails",
    "/customers/adjustCoins",
    "/coupons/quote",
    "/coupons/available",
    "/coupons/list",
    "/coupons/usage",
    "/coupons/create",
    "/coupons/active",
    "/coupons/issue",
    "/pos-sync/divergences/report",
    "/pos-sync/divergences/resolve",
    "/petpooja/testRunner",
    "/admin/stores/resolveWrite",
  ],
  requireAppCheck
);

// App Check runs BEFORE the limiter and before body parsing: an un-attested
// request to an enrolled route is refused for the cost of a header check, and
// — the reason it sits above `resolveRateLimitIdentity` — no ID token is ever
// verified for traffic App Check already rejected (pinned by
// tests/orders.createWalkIn-appcheck.test.ts).
//
// Identity next (stamps the verified uid the limiters key on), then the budgets.
app.use(resolveRateLimitIdentity);
app.use(limiter);
// Webhook budget, applied to webhook paths only (the general limiter above
// skips exactly those). Placed here — before body parsing and long before any
// route — so a refused delivery never reaches a parser or a handler.
app.use(webhookLimiter);
// Dedicated IP-keyed budget for the unauthenticated browser-error beacon so a
// crash loop or flood cannot spend the general 100/15-min NAT budget and is
// refused before any body bytes are buffered.
app.use(errorReportLimiter);

// NOTE: body parsing is registered once, in `apiBodyParsers` below, BEFORE the
// route definitions. Do not reintroduce a parser here.

/**
 * JSON body errors must fail CLOSED in the API's own contract, not as Express's
 * default HTML page. Two distinct cases:
 *  - malformed JSON: 400 with a machine code, so a client can react;
 *  - oversized body: 413 (the parser's real verdict), never a 5xx.
 *
 * NOTE (deliberate): the parser still runs before auth, because the webhook
 * routes need the raw bytes and their signature covers the body. A caller can
 * therefore force parsing up to the 2 MB cap before authentication. That is
 * bounded and rate-limited above, and is recorded as a hardening note rather
 * than pretending auth precedes parsing.
 */
const jsonBodyErrorHandler = (err: any, _req: any, res: any, next: any) => {
  if (!err) return next();
  const type = String(err?.type || "");
  if (type === "entity.parse.failed") {
    res.status(400).json({ error: "Malformed JSON body", code: "INVALID_JSON" });
    return;
  }
  if (type === "entity.too.large") {
    res.status(413).json({ error: "Request body too large", code: "PAYLOAD_TOO_LARGE" });
    return;
  }
  next(err);
};

// Body parsing for the API routes is installed as ONE router BEFORE the route
// definitions. An earlier revision registered `express.json()` after the routes,
// so malformed JSON was rejected by the per-route parser and Express answered
// with its default HTML page instead of this module's JSON contract.
//
// Cycle 10 (2026-11-24): a comma-joined media type (`application/json,
// application/json`) makes `type-is` skip parsing, and every route then sees a
// `{}` body - a field-level 400 on checkout for a pure transport fault. The
// matcher below accepts a list made entirely of JSON media types, because
// already-shipped APKs and cached bundles carry the defect and must keep working;
// a list mixing JSON with another type is refused with a typed 415.
const rawBodyCapture = (req: any, _res: any, buf: Buffer) => {
  req.rawBody = buf;
};
const requireJsonWebhookContentType = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (!isJsonBodyMediaType(req)) {
    res.status(415).json({
      code: "UNSUPPORTED_MEDIA_TYPE",
      error: "Unsupported Media Type: Content-Type must be JSON.",
    });
    return;
  }
  next();
};
const globalJsonParser = express.json({
  limit: "2mb",
  verify: rawBodyCapture,
  type: isJsonBodyMediaType as any,
});
const apiBodyParsers = express.Router();
apiBodyParsers.use(normalizeJsonMediaType() as any);
apiBodyParsers.use((req, res, next) => {
  // `/api/error-report` enforces its own 2 KiB parser (JSON + text/plain).
  if (isErrorReportPath(req.path)) {
    next();
    return;
  }
  globalJsonParser(req, res, next);
});
apiBodyParsers.use(jsonBodyErrorHandler as any);
app.use(apiBodyParsers);

const REGION = "asia-south1";

app.get("/health", (_req, res) => {
  res.status(200).json({ status: "healthy", timestamp: new Date().toISOString(), service: "burgonomics-api" });
});

// Minimum native versions, served from Firestore app_config/native (seeded by
// ops; permissive defaults keep old builds working until ops sets minimums).
// Clients compare their build and force-update when below minimum.
app.get("/config/app", async (_req, res) => {
  try {
    const { db } = await import("./core/firebase");
    const snap = await db.collection("app_config").doc("native").get();
    const data = (snap.exists ? snap.data() : undefined) as any;
    res.status(200).json({
      iosMin: data?.iosMin || "0.0.0",
      androidMin: data?.androidMin || "0.0.0",
      iosLatest: data?.iosLatest || null,
      androidLatest: data?.androidLatest || null,
      forceUpdateMessage:
        data?.forceUpdateMessage || "Please update Burgonomics to the latest version to continue.",
    });
  } catch (err: any) {
    // Config unreadable: stay permissive (clients proceed), log server-side.
    console.warn("[Config] app_config/native read failed, serving permissive defaults:", err?.message || err);
    res.status(200).json({
      iosMin: "0.0.0",
      androidMin: "0.0.0",
      iosLatest: null,
      androidLatest: null,
      forceUpdateMessage: "Please update Burgonomics to the latest version to continue.",
    });
  }
});

// ==========================================
// 1. PAYMENT ROUTES
// ==========================================

app.post("/payments/createPaymentOrder", optionalAuthWithRevocationCheck, validateBody(createPaymentOrderSchema), async (req: AuthenticatedRequest, res) => {
  try {
    // P0 (auth-bound customer identity): an authenticated caller ALWAYS pays
    // as themselves — the body customerId is never honoured (it used to let
    // an anonymous caller debit ANOTHER user's loyalty coins). Unauthenticated
    // callers are "guest" only, never a body-supplied id.
    const customerId = req.user?.uid || "guest";
    // `fulfillment` is a legacy alias for orderType (spec §1) — normalize and
    // strip before the service sees the body.
    const { fulfillment: _fulfillmentAlias, ...rest } = req.body as Record<string, any>;
    const orderType = normalizeOrderType(req.body as any);
    // validateBody(createPaymentOrderSchema) guarantees items/orderType at
    // runtime; the rest-spread widens to Record<string, any>, hence the cast.
    const result = await createPaymentOrder({ ...rest, orderType, customerId } as CreateOrderParams);
    res.status(200).json(result);
  } catch (err: any) {
    // Pass through service status codes (400 validation, 503 retryable
    // outage — the client retries the SAME idempotencyKey, never a fresh one).
    // A 500 is not a contract: it gets the fixed body (FIX-H1).
    const status = err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 404 || err.statusCode === 409 || err.statusCode === 503 ? err.statusCode : 500;
    respondRouteError(res, err, status, {
      scope: "payments/createPaymentOrder",
      message: "Failed to create payment order",
      code: "PAYMENT_ORDER_FAILED",
      extra: { ...(err?.code ? { code: err.code } : {}) },
      // Gateway order creation is an upstream provider call: a provider-origin
      // failure keeps the route's documented retryable 503, with OUR text.
      // The customer must retry with the SAME idempotencyKey — a fresh key would
      // mint a second gateway order. The client is deliberately unchanged.
      providerFailure: {
        status: 503,
        message:
          "Payment gateway is temporarily unavailable — please retry checkout (you will not be charged twice).",
        code: "PAYMENT_ORDER_FAILED",
      },
    });
  }
});

// POST /checkout/fees (R5): the checkout screen's ONLY source of packaging and
// delivery fees. Auth is required (a quote is owned by its uid), the body is
// zod-validated, and the route runs behind the normal rate limiter + App Check.
app.post("/checkout/fees", requireAuth, quoteRateLimiter, globalQuoteGate, validateBody(checkoutFeesSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const body = req.body as Record<string, any>;
    const result = await resolveCheckoutFees({
      storeId: body.storeId,
      branchId: body.branchId,
      orderType: normalizeOrderType(body as any),
      dropLat: body.dropLat,
      dropLng: body.dropLng,
      // The caller's own uid - never a body-supplied identity.
      customerId: req.user?.uid,
    });
    res.status(200).json(result);
  } catch (err: any) {
    const status =
      err.statusCode === 400 ||
      err.statusCode === 401 ||
      err.statusCode === 409 ||
      err.statusCode === 422 ||
      err.statusCode === 503
        ? err.statusCode
        : 500;
    respondRouteError(res, err, status, {
      scope: "checkout/fees",
      message: "Failed to resolve checkout fees",
      code: "CHECKOUT_FEES_FAILED",
      extra: { ...(err?.code ? { code: err.code } : {}) },
    });
  }
});

// ==========================================
// 1b. COUPON ROUTES (one server-side authority)
// ==========================================
// The customer app's ONLY way to learn a discount. Prices come from the
// catalogue server-side; the client never sends a subtotal or a discount.
app.post(
  "/coupons/quote",
  optionalAuthWithRevocationCheck,
  quoteRateLimiter,
  globalQuoteGate,
  validateBody(couponQuoteSchema),
  handleCouponQuote
);
app.get(
  "/coupons/available",
  optionalAuthWithRevocationCheck,
  couponAvailableLimiter,
  handleListAvailableCoupons
);

// Staff management: owner / brand roles only. Branch staff cannot create or
// disable a brand-wide promotion.
const COUPON_ADMIN_ROLES = ["brand_owner", "developer", "regional_manager"] as const;
app.get(
  "/coupons/list",
  requireAuth,
  couponListLimiter,
  requireRole([...COUPON_ADMIN_ROLES]),
  handleListCoupons
);
app.get(
  "/coupons/usage",
  requireAuth,
  couponUsageLimiter,
  requireRole([...COUPON_ADMIN_ROLES]),
  handleCouponUsage
);
app.post(
  "/coupons/create",
  requireAuth,
  requireRole([...COUPON_ADMIN_ROLES]),
  couponMutateLimiter,
  handleCreateCoupon
);
app.post(
  "/coupons/active",
  requireAuth,
  requireRole([...COUPON_ADMIN_ROLES]),
  couponMutateLimiter,
  handleSetCouponActive
);
app.post(
  "/coupons/issue",
  requireAuth,
  requireRole([...COUPON_ADMIN_ROLES]),
  couponMutateLimiter,
  handleIssueCoupon
);

app.post("/payments/verifyPayment", optionalAuthWithRevocationCheck, validateBody(verifyPaymentSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const body = req.body as Record<string, any>;
    // Legacy shape { paymentId, orderId, signature }: the lone orderId is the
    // GATEWAY order id — the internal id resolves server-side through the
    // payment intent (spec §2). Canonical shape carries both ids.
    const params =
      typeof body.razorpayPaymentId === "string"
        ? {
            orderId: body.orderId as string,
            razorpayOrderId: body.razorpayOrderId as string,
            razorpayPaymentId: body.razorpayPaymentId as string,
            razorpaySignature: body.razorpaySignature as string,
          }
        : {
            orderId: "",
            razorpayOrderId: body.orderId as string,
            razorpayPaymentId: body.paymentId as string,
            razorpaySignature: body.signature as string,
          };
    // Ownership gating (spec §2): null = unauthenticated caller (guest) — the
    // response then carries NO order payload unless a matching guest intent
    // binds the payment. undefined would mean "trusted internal path", which
    // the HTTP surface can never produce.
    const result = await verifyPayment(
      params,
      req.user?.uid ? { uid: req.user.uid } : null
    );
    res.status(200).json(result);
  } catch (err: any) {
    // Pass through service status codes — notably 202 TRANSFER_IN_PROGRESS
    // (client retries verify with the same key in ~2s). Degrading it to 400
    // makes clients treat a live transfer as a hard failure and re-pay.
    // 401 INVALID_SIGNATURE must also pass through: collapsing a forged or
    // empty signature into a generic 400 hides an auth failure behind a
    // validation error (Track-2 mandate: signature refusals answer 401).
    const status = err.statusCode === 202 || err.statusCode === 401 || err.statusCode === 404 || err.statusCode === 409 || err.statusCode === 502 || err.statusCode === 503 ? err.statusCode : 400;
    if (err.statusCode === 202 && Number.isFinite(err.retryAfterMs)) {
      res.setHeader("Retry-After", String(Math.ceil(err.retryAfterMs / 1000)));
    }
    // The `: 400` fallback exists for a service refusal without a status, not
    // for a crash: an untyped throw is answered as the 500 it is (FIX-H1).
    respondRouteError(res, err, status, {
      scope: "payments/verifyPayment",
      message: "Payment verification failed",
      code: "PAYMENT_VERIFY_FAILED",
      extra: {
        code: err?.code,
        ...(err.statusCode === 202 && Number.isFinite(err.retryAfterMs)
          ? { retryAfterMs: err.retryAfterMs }
          : {}),
      },
      opaqueWhenUntyped: true,
    });
  }
});

app.post(
  "/payments/refund",
  requireAuth,
  requireRole(["brand_owner", "developer", "support"]),
  validateBody(refundSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await autoRefund(req.body, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      // Pass through service status codes (400 validation, 404 not found,
      // 409 already-refunded, 502 gateway failure) so the UI can distinguish
      // "already refunded — do not retry" from retryable outages.
      const status = err.statusCode === 400 || err.statusCode === 404 || err.statusCode === 409 || err.statusCode === 502 ? err.statusCode : 500;
      respondRouteError(res, err, status, {
        scope: "payments/refund",
        message: "Refund failed",
        code: "REFUND_FAILED",
        extra: { code: err?.code },
        // A proven gateway rejection (provider-origin) keeps the route's
        // documented 502 `REFUND_GATEWAY_FAILED` contract, with fixed text —
        // never the gateway's description. A provider error that is UNCERTAIN
        // is answered locally (409 REFUND_RECONCILIATION_REQUIRED) and carries
        // no marker, so it keeps its own message.
        providerFailure: {
          status: 502,
          message:
            "Refund was refused by the payment provider and no money was moved. Retry or reconcile before issuing another refund.",
          code: "REFUND_GATEWAY_FAILED",
        },
      });
    }
  }
);

app.post(
  "/payments/recheckPayment",
  requireAuth,
  recheckPaymentLimiter,
  validateBody(recheckPaymentSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { recheckDraftPayment } = await import("./modules/payments/recheckPayment");
      const { db } = await import("./core/firebase");
      const result = await recheckDraftPayment({
        db,
        customerId: req.user?.uid ?? "",
        internalOrderId: req.body.orderId,
      });
      res.status(200).json({ outcome: result.outcome, orderId: result.orderId });
    } catch (err: any) {
      const status =
        typeof err?.statusCode === "number" && [400, 403, 404, 503].includes(err.statusCode)
          ? err.statusCode
          : 500;
      respondRouteError(res, err, status, {
        scope: "payments/recheckPayment",
        message: "Could not verify payment status",
        code: "PAYMENT_RECHECK_FAILED",
        extra: { ...(typeof err?.code === "string" ? { code: err.code } : {}) },
      });
    }
  }
);

app.post("/payments/webhook", requireJsonWebhookContentType, handleRazorpayWebhook);

app.post("/payouts/webhook", requireJsonWebhookContentType, async (req, res) => {
  const { handleRazorpayXPayoutWebhook } = await loadPayouts();
  await handleRazorpayXPayoutWebhook(req, res);
});

// Loop 7/120: refund-request disposition (reject path). Staff-only, validated
// (reason required), fail-closed 404/409 from the service. Approval never
// flows through here — money release is POST /payments/refund only.
app.post(
  "/refunds/dispose",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"]),
  validateBody(disposeRefundSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const decidedBy = req.user?.email || req.user?.uid || "staff";
      const result = await disposeRefundRequest({ ...req.body, decidedBy, caller: req.user });
      res.status(200).json(result);
    } catch (err: any) {
      const status = err.statusCode === 404 || err.statusCode === 409 ? err.statusCode : staffErrorStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "refunds/dispose",
        message: "Failed to dispose refund request",
        code: "REFUND_DISPOSE_FAILED",
      });
    }
  }
);

// Branch-scoped refund ledger read. `refunds/*` stays brand-only in Firestore
// rules, so a till operator cannot read the counter-return row they must close
// directly: this Admin-SDK route re-proves each row against its linked order
// with the same branch guard money writes use. The body only narrows results;
// no gateway ids are ever returned. Same staff roles as /refunds/dispose.
app.post(
  "/refunds/list",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"]),
  validateBody(listRefundsSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await listRefundsForStaff({ ...req.body, caller: req.user });
      res.status(200).json(result);
    } catch (err: any) {
      const status = staffErrorStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "refunds/list",
        message: "Failed to list refund requests",
        code: "REFUND_LIST_FAILED",
      });
    }
  }
);

// Counter-UPI till return: staff closes a PENDING counter return row by
// recording money handed back at the outlet, plus HOW (the customer's choice:
// "upi" back through UPI or "cash" at the counter — required by the schema and
// part of the replay identity). NEVER a gateway payout — the row carries no
// payment id by design. Role stack matches /refunds/dispose; the
// service additionally enforces branch scope on the linked order and refuses
// over-returns/non-counter/non-PENDING rows with 404/409/422. The response
// carries `outstandingBeforePaise` so the client can key retries on state,
// not on the amount (two equal partial returns are NOT a replay).
app.post(
  "/refunds/markCounterReturn",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"]),
  validateBody(markCounterReturnSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const expectedOutstandingPaise =
        req.body.expectedOutstandingPaise ??
        req.body.outstandingBeforePaise ??
        counterReturnStateFromHeader(
          req.body.refundId,
          req.get("X-Idempotency-Key") || undefined
        );
      const result = await markCounterUpiReturn({
        ...req.body,
        expectedOutstandingPaise,
        processedBy: req.user?.uid,
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      const status = [404, 409, 422].includes(err.statusCode)
        ? err.statusCode
        : staffErrorStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "refunds/markCounterReturn",
        message: "Failed to record counter return",
        code: "COUNTER_RETURN_FAILED",
      });
    }
  }
);

// Delivered-COD cash hand-back: staff record cash already handed back at the
// outlet on a delivered COD order. NEVER a gateway payout — a COD order has
// no Razorpay payment, and the row carries no payment id by design. Role
// stack matches /refunds/dispose + /refunds/markCounterReturn; the service
// additionally enforces branch scope on the order, the delivered/cash gates
// and the outstanding cap (404/409/422), and writes the shared receipt fields
// settlement deducts. Optional `refundId` names the one accumulating row;
// omitted, the id is derived from (orderId, outstanding state, amount) so a
// state-keyed retry replays as a no-op. Deliberately NOT App Check-enrolled
// (see the enrollment note above) until a client ships through
// partnerFunctionsApi, which attaches the header on every call.
app.post(
  "/refunds/recordCashReturn",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"]),
  validateBody(recordCashReturnSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const expectedOutstandingPaise =
        req.body.expectedOutstandingPaise ??
        req.body.outstandingBeforePaise ??
        cashReturnStateFromHeader(
          req.body.orderId,
          req.get("X-Idempotency-Key") || undefined
        );
      const result = await recordCodCashReturn({
        ...req.body,
        expectedOutstandingPaise,
        processedBy: req.user?.uid,
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      const status = [404, 409, 422].includes(err.statusCode)
        ? err.statusCode
        : staffErrorStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "refunds/recordCashReturn",
        message: "Failed to record COD cash return",
        code: "COD_CASH_RETURN_FAILED",
      });
    }
  }
);

// Loop 25/120: discrepancy resolution. Staff-only, validated, fail-closed
// 404/409 from the service. Resolving parks the ops review row as resolved
// with an attributed record — never a local-only clear.
app.post(
  "/discrepancies/resolve",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"]),
  validateBody(resolveDiscrepancySchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const decidedBy = req.user?.email || req.user?.uid || "staff";
      const result = await resolveDiscrepancy({ ...req.body, decidedBy, caller: req.user });
      res.status(200).json(result);
    } catch (err: any) {
      const status = err.statusCode === 404 || err.statusCode === 409 ? err.statusCode : staffErrorStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "discrepancies/resolve",
        message: "Failed to resolve discrepancy",
        code: "DISCREPANCY_RESOLVE_FAILED",
      });
    }
  }
);

// Readiness-6: server staff invite. Brand-only (route + in-function assert),
// validated (strict schema rejects PINs and unknown keys), idempotent per
// email (re-invite updates claims). Closes the Loop 43 carryover — the
// partner invite wrote rules-denied docs and failed with nowhere to go.
app.post(
  "/staff/invite",
  requireAuth,
  staffInviteLimiter,
  requireRole(["brand_owner", "developer"]),
  validateBody(InviteStaffSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await inviteStaffMember(req.body, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      const status = preserveTypedServiceStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "staff/invite",
        message: "Failed to invite staff member",
        code: "STAFF_INVITE_FAILED",
        extra: { ...(typeof err?.code === "string" && err.code ? { code: err.code } : {}) },
      });
    }
  }
);

// Readiness-8: customer broadcast (queued since Loop 22). Brand-only,
// validated, measured counts only — the partner drafts page finally has a
// real send path to call. Audience is all registered devices until
// segmentation lands (documented in the service).
app.post(
  "/notifications/broadcast",
  requireAuth,
  notificationsBroadcastLimiter,
  requireRole(["brand_owner", "developer"]),
  validateBody(BroadcastSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await broadcastToDevices(req.body, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      const status = err.statusCode === 400 ? err.statusCode : 500;
      respondRouteError(res, err, status, {
        scope: "notifications/broadcast",
        message: "Failed to send broadcast",
        code: "BROADCAST_FAILED",
      });
    }
  }
);

// ==========================================
// Franchise bank details — BRAND ONLY (storage, no payouts)
// ==========================================
//
// `branches/*` is readable by every staff role, so bank identity lives only in
// `branch_secrets/{branchId}` and only these two routes may touch it. Both use
// the same brand gate as the other privileged ops routes; the service also
// checks the branch exists, stamps the actor/timestamp, writes an audit row
// without the account number, and returns ONLY a masked account on reads.

app.post(
  "/branches/bankDetails",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  validateBody(branchBankDetailsSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await setBranchBankDetails(req.body, String(req.user?.uid ?? ""));
      res.status(200).json(result);
    } catch (err: unknown) {
      const status = err instanceof BranchBankDetailsError ? err.statusCode : 500;
      respondRouteError(res, err, status, {
        scope: "branches/bankDetails",
        message: "Failed to store branch bank details",
        code: "BRANCH_BANK_DETAILS_FAILED",
      });
    }
  }
);

app.get(
  "/branches/bankDetails",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const parsed = branchBankDetailsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid query",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
      return;
    }
    try {
      res.status(200).json(await getBranchBankDetails(parsed.data.branchId));
    } catch (err: unknown) {
      const status = err instanceof BranchBankDetailsError ? err.statusCode : 500;
      respondRouteError(res, err, status, {
        scope: "branches/bankDetails",
        message: "Failed to read branch bank details",
        code: "BRANCH_BANK_DETAILS_READ_FAILED",
      });
    }
  }
);

// ==========================================
// 2. PETPOOJA POS ROUTES
// ==========================================

app.post(
  "/petpooja/status",
  requireAuth,
  requireRole([
    "brand_owner",
    "developer",
    "regional_manager",
    "branch_owner",
    "branch_staff",
  ]),
  async (req: AuthenticatedRequest, res) => {
    const parsed = petpoojaStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "branchId is required" });
      return;
    }
    const { branchId } = parsed.data;
    const user: any = req.user;
    const isBrand =
      user?.isBrandAdmin === true || user?.role === "brand_owner" || user?.role === "developer";
    if (!isBrand) {
      const scope: string[] = Array.isArray(user?.branchIds) ? user.branchIds : [];
      if (!scope.includes(branchId)) {
        res.status(403).json({ error: "Forbidden: this outlet is outside your scope" });
        return;
      }
    }
    try {
      const status = await getPetpoojaBranchStatus(branchId);
      res.status(200).json(status);
    } catch (err: any) {
      res.status(500).json({ error: "Could not read the Petpooja link status" });
    }
  }
);

app.post(
  "/petpooja/syncMenu",
  requireAuth,
  requireRole(["brand_owner", "developer", "regional_manager", "branch_owner"]),
  validateBody(syncMenuSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const branchId = req.body.branchId;
      if (!branchId) {
        res.status(400).json({ error: "branchId is required" });
        return;
      }
      const result = await syncPetpoojaMenu(branchId, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      // #10 per-branch lease: a concurrent sync is a typed 409 (not a 500 —
      // the operator's click raced the scheduler/manual/vendor sync, and a
      // retry in a few seconds is the correct response); a lease-store
      // fault is a typed 503 (fail-closed, retryable once the store heals).
      if (isMenuSyncBusyError(err)) {
        res.status(409).json({ code: "MENU_SYNC_BUSY", error: err.message });
        return;
      }
      if (isMenuSyncLeaseUnavailableError(err)) {
        res.status(503).json({ code: "MENU_SYNC_LEASE_UNAVAILABLE", error: err.message });
        return;
      }
      respondRouteError(res, err, staffErrorStatus(err, 500), {
        scope: "petpooja/syncMenu",
        message: "Menu sync failed",
        code: "MENU_SYNC_FAILED",
      });
    }
  }
);

async function rejectInvalidPetpoojaWebhook(
  res: Response,
  endpoint: "/petpooja/stockWebhook" | "/petpooja/menu-sync" | "/petpooja/webhook"
): Promise<void> {
  await auditPetpoojaWebhook({
    endpoint,
    outcome: "error",
    restId: null,
    detail: "invalid webhook payload shape",
  });
  res.status(400).json({ error: "Invalid webhook payload", code: "INVALID_WEBHOOK_PAYLOAD" });
}

// F6: a stock toggle that was NOT applied must be answered non-2XX (a
// version conflict or local write failure used to answer 200: a silent
// 86ing loss). 503 tells Petpooja to redeliver.
// Auth is the static Bearer token (verifyPetpoojaAuth): an unauthenticated
// call never reaches this handler at all — it is answered 401 at the gate,
// so it cannot 86 an item or leave a hint row. The flag is still forwarded
// strict-boolean so a future wiring change stays default-deny.
app.post("/petpooja/stockWebhook", verifyPetpoojaAuth, guardPetpoojaReplay, async (req, res) => {
  const parsed = petpoojaStockWebhookEnvelopeSchema.safeParse(req.body === undefined ? {} : req.body);
  if (!parsed.success) { await rejectInvalidPetpoojaWebhook(res, "/petpooja/stockWebhook"); return; }
  const p = parsed.data as any;
  try {
    const result = await handlePetpoojaStockWebhook(p, {
      authenticated: (req as any).petpoojaAuthenticated === true,
    });
    const retryable = result?.retryable === true;
    const reply = stockWebhookReply(result);
    // THE BATCH IS NOT A STRING FIELD. `itemID` is a caller-controlled array
    // (documented as an array) and used to be stored whole, so one 5,000-id push
    // wrote a payload-sized value into this row. Summarise it.
    //
    // A batch that only PARTLY applied must not read as a clean success in the
    // trail either: `outcome` stays `ok | error` (the schema), and a partial is
    // surfaced as `error` plus an explicit `partial: n/m` detail.
    const partial = result?.outcome === "partial";
    await auditPetpoojaWebhook({
      endpoint: "/petpooja/stockWebhook",
      outcome: stockAuditOutcome(result),
      restId: p.rest_id ?? p.restID ?? p.restId ?? null,
      itemId: summariseStockItemRef(p.item_id ?? p.itemID ?? p.itemId ?? null),
      partial: stockAuditPartialCount(result),
      detail: retryable
        ? `not applied (${result.reason || "retry"}) — answered 503 for redelivery`
        : partial
          ? `partial batch — ${result.reason || "some ids not applied"}`
          : undefined,
    });
    // The body is the vendor's documented Item On/Off reply in both cases; only
    // the status differs, so a redelivery is still fail-closed (503) while a
    // merchant reading the body sees the documented shape.
    res.status(reply.httpStatus).json(reply.body);
  } catch (err: any) {
    await auditPetpoojaWebhook({
      endpoint: "/petpooja/stockWebhook",
      outcome: "error",
      restId: p.rest_id ?? p.restID ?? p.restId ?? null,
      itemId: summariseStockItemRef(p.item_id ?? p.itemID ?? p.itemId ?? null),
      detail: err?.message,
    });
    respondInternalError(res, err, {
      scope: "petpooja/stockWebhook",
      message: "Stock webhook failed",
      code: "STOCK_WEBHOOK_FAILED",
    });
  }
});

// Menu push webhook: Petpooja desktop POS notifies us of catalog changes and
// we re-pull the authoritative menu for the linked outlet. Auth is the static
// Bearer token (verifyPetpoojaAuth) like every other inbound POS webhook — an
// unauthenticated menu-sync trigger is answered 401 at the gate and can never
// fan out catalog pulls.
app.post("/petpooja/menu-sync", verifyPetpoojaAuth, guardPetpoojaReplay, async (req, res) => {
  const parsed = petpoojaMenuSyncWebhookEnvelopeSchema.safeParse(req.body === undefined ? {} : req.body);
  if (!parsed.success) { await rejectInvalidPetpoojaWebhook(res, "/petpooja/menu-sync"); return; }
  const p = parsed.data as any;
  try {
    const result = await handlePetpoojaMenuWebhook(p);
    // A menu PUSH nests the outlet code in `restaurants[0].details.menusharingcode`,
    // NOT in a top-level rest_id — so auditing only the top-level keys recorded
    // `restId: null` for every refused push and hid WHICH outlet failed (observed
    // live: a dashboard "Burgonomics API Menu" error whose audit row named no
    // outlet). Resolve it the same way the handler does.
    const restId = extractMenuRestId(p);
    await auditPetpoojaWebhook({
      endpoint: "/petpooja/menu-sync",
      outcome: "ok",
      restId,
      itemCount: result.itemCount,
      detail: result.success ? undefined : "outlet not linked — catalog pull skipped",
    });
    // success:false (unlinked outlet) is still a 200 — the payload was valid,
    // there is nothing for Petpooja to retry; the skip was logged loudly. The
    // reason is included so the dashboard/bus shows WHY it was refused instead
    // of a bare failure.
    //
    // A push we actually ingested is acknowledged with the vendor's DOCUMENTED
    // body (`{"success":"1","message":"Menu items are successfully listed."}`):
    // our internal itemCount is diagnostic, not part of the documented reply.
    res.status(200).json(
      result.success
        ? menuPushAck()
        : {
            ...result,
            reason: `outlet ${restId || "(unidentified)"} is not linked — no branch carries it as petpoojaStoreId (Runbook §5)`,
          }
    );
  } catch (err: any) {
    await auditPetpoojaWebhook({
      endpoint: "/petpooja/menu-sync",
      outcome: "error",
      restId: extractMenuRestId(p),
      detail: err?.message,
    });
    // A vendor-side lookup refusal (e.g. the outlet's menu file is not
    // provisioned yet) is transient: 400 would tell Petpooja "your request was
    // malformed — do not retry". Answer 503 so it retries. Genuine caller errors
    // (missing rest_id) and malformed bodies keep their 400. The mapping lives in
    // menuSyncFailureStatus (menu-sync module) so it can be unit-tested without
    // booting the app; the marker property, never the message text, decides it —
    // which is also why the marked refusals may keep their own wording (FIX-H1).
    const status = menuSyncFailureStatus(err);
    respondRouteError(res, err, status, {
      scope: "petpooja/menu-sync",
      message: "Menu webhook failed",
      code: "MENU_WEBHOOK_FAILED",
    });
  }
});

// `petpoojaAuthenticated` is set by verifyPetpoojaAuth: true only for a
// caller that presented the matching static Bearer token. The ONE
// credential-less admission is the documented bare `{restID}` Get Store
// Status read, which is marked false and stays read-only. The handler is
// default-deny, so an absent flag must never read as trusted.
//
// The handler answers the documented Get/Update Store Status callbacks
// itself and hands back that reply, so this route sends the vendor's
// documented body instead of a bare {"status":"success"}.
app.post("/petpooja/webhook", verifyPetpoojaAuth, guardPetpoojaReplay, async (req, res) => {
  const parsed = petpoojaOrderWebhookEnvelopeSchema.safeParse(req.body === undefined ? {} : req.body);
  if (!parsed.success) { await rejectInvalidPetpoojaWebhook(res, "/petpooja/webhook"); return; }
  const p = parsed.data as any;
  try {
    const detailed = await handlePetpoojaWebhookDetailed(p, {
      authenticated: (req as any).petpoojaAuthenticated === true,
    });
    const storeReply = detailed.reply;
    if (storeReply) {
      await auditPetpoojaWebhook({
        endpoint: "/petpooja/webhook",
        outcome: storeReply.body?.status === "success" ? "ok" : "error",
        payload: p,
        orderId: detailed.orderId,
        event: detailed.outcome,
        detail: `store-status ${storeReply.kind}`,
      });
      res.status(storeReply.httpStatus).json(storeReply.body);
      return;
    }
    // #18: audit the DETAILED outcome honestly (applied/parked/replay/
    // untrusted/terminal-conflict) instead of a blanket `ok`. `orderId`
    // prefers the handler's resolved id, falling back to every wire alias
    // (order_id / clientOrderID / client_order_id / orderID /
    // petpooja_order_id).
    await auditPetpoojaWebhook({
      endpoint: "/petpooja/webhook",
      outcome: orderWebhookAuditOutcome(detailed),
      // Pass the raw body so the audit derives restId through the shared
      // extractor (rest_id ?? restId ?? restID ?? restaurantid, mirroring the
      // handler). An order-status callback carries the outlet id as `restID`,
      // which the previous inline `rest_id ?? restId` list dropped to null.
      payload: p,
      orderId:
        detailed.orderId ??
        p.order_id ?? p.clientOrderID ?? p.client_order_id ?? p.orderID ?? p.petpooja_order_id ?? null,
      event: detailed.outcome,
      detail: detailed.reason || undefined,
    });
    res.status(200).json({ status: "success" });
  } catch (err: any) {
    const retryable = isPetpoojaWebhookRetryableError(err);
    await auditPetpoojaWebhook({
      endpoint: "/petpooja/webhook",
      outcome: "error",
      // See the ok-branch note: derive restId from the raw body via the shared
      // extractor so a `restID`-shaped callback is attributed, not nulled.
      payload: p,
      orderId: p.order_id ?? p.clientOrderID ?? p.client_order_id ?? p.orderID ?? p.petpooja_order_id ?? null,
      event: retryable ? err.kind : undefined,
      detail: err?.message,
    });
    if (retryable) {
      // #18: transient lookup/park failure - 503 releases the replay-guard
      // claim (>=500 settlement) and the vendor redelivers. Never a 200.
      respondRouteError(res, err, 503, {
        scope: "petpooja/webhook",
        message: "Petpooja webhook temporarily unavailable - retry",
        code: err.code || "PETPOOJA_WEBHOOK_RETRYABLE",
      });
      return;
    }
    const typedStatus = Number(err?.statusCode);
    if (Number.isInteger(typedStatus) && typedStatus >= 400 && typedStatus < 500) {
      // A permanently malformed/unclassifiable callback: answer a 4xx so the
      // vendor stops retrying a body that can never be applied.
      respondRouteError(res, err, typedStatus, {
        scope: "petpooja/webhook",
        message: "Petpooja webhook payload was not understood",
        code: err.code || "PETPOOJA_WEBHOOK_BAD_REQUEST",
      });
      return;
    }
    respondInternalError(res, err, {
      // Reachable WITHOUT a credential (the documented bare Get Store Status
      // read), which is exactly why the failure text must not be the error's.
      scope: "petpooja/webhook",
      message: "Petpooja webhook failed",
      code: "PETPOOJA_WEBHOOK_FAILED",
    });
  }
});

app.post(
  "/petpooja/pushOrder",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(pushOrderSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const orderId = req.body.orderId;
      // KOT-IDEMPOTENCY: the Partner app stamps the push AND every outbox replay
      // of that same KOT with `X-Idempotency-Key: kot-<orderId>`. The raw header
      // goes to the service, which answers a replay from the acceptance it
      // already recorded instead of ringing the kitchen twice. A present but
      // unusable key is a typed 400 — never a silently ignored header, which
      // would let the very replay the key exists for print a second KOT.
      const success = await pushOrderToPetpooja(orderId, req.user, {
        idempotencyKey: req.headers["x-idempotency-key"],
      });
      res.status(200).json({ success });
    } catch (err: any) {
      // A failed push-claim transaction (`PETPOOJA_CLAIM_UNAVAILABLE`, typed
      // 503 from orderPush) and a disabled bridge both left NOTHING written
      // unless queued: make the staff-requested push durable for the retry
      // worker (idempotent no-op when acceptance/park/processing owns the
      // row) and answer 503, never a bare 500 that hides the queue outcome.
      const retryablePosRefusal =
        err?.code === "PETPOOJA_CLAIM_UNAVAILABLE" || err?.code === "PETPOOJA_DISABLED";
      if (retryablePosRefusal && typeof queueOrderForPetpoojaRetry === "function") {
        // Caller-present queueing is admission-gated inside
        // `queueOrderForPetpoojaRetry` (strict manual predicate on a fresh
        // snapshot): an unpaid manual push during a disabled bridge / failed
        // claim writes NO `pending_retry` — it just answers 503 below, so the
        // caller-less scheduler can never inherit an unadmitted ticket.
        await queueOrderForPetpoojaRetry(req.body.orderId, req.user).catch(() => false);
      }
      const status =
        err?.code === "KOT_IDEMPOTENCY_KEY_INVALID"
          ? 400
          : err?.code === "ORDER_NOT_PAID"
            ? 409
            : retryablePosRefusal
              ? 503
              : staffErrorStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "petpooja/pushOrder",
        message: "KOT push failed",
        code: "KOT_PUSH_FAILED",
      });
    }
  }
);

// P1-K: staff reconciliation of an ambiguous KOT. The order is parked because
// the POST may or may not have reached the outlet; no API can ask Petpooja
// (no lookup route exists), so staff confirm the PRINT at the POS and mark it
// done, or confirm it did NOT print and allow exactly one deliberate retry.
// Never a blind re-push: the service refuses an order that is not parked.
app.post(
  "/petpooja/resolveKot",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(resolveKotAmbiguitySchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await resolvePetpoojaKotAmbiguity(
        req.body.orderId,
        req.body.resolution,
        req.user as any,
        // Optional: a client decision token simply adds another seam against
        // replaying the SAME staff press (the server already dedupes on the
        // acceptance generation).
        req.body.idempotencyToken ? { idempotencyToken: req.body.idempotencyToken } : undefined
      );
      res.status(200).json(result);
    } catch (err: any) {
      respondRouteError(res, err, staffErrorStatus(err, 409), {
        scope: "petpooja/resolveKot",
        message: "KOT reconciliation failed",
        code: "KOT_RECONCILE_FAILED",
      });
    }
  }
);

app.post(
  "/petpooja/pushStock",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(pushStockSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { branchId, itemId, inStock } = req.body;
      const result = await pushItemStockToPetpooja(branchId, itemId, inStock, req.user);
      if (isPosManagedStockPush(result)) {
        // The vendor owns item availability: we never pushed, so there is no
        // failure to report. The local (online-ordering) toggle has already
        // landed; staff toggle availability at the Petpooja POS itself.
        res.status(200).json({
          success: true,
          posManaged: true,
          message:
            "Item availability is managed on the Petpooja POS. This change applies to online ordering only.",
        });
        return;
      }
      if (!result) {
        // Fail-closed to the KDS: apiRequest only throws on non-2xx, so a
        // 200 {success:false} would read as "synced" in the Partner app and
        // the kitchen would believe a rejected/unreachable POS toggle landed.
        // 502 is retryable client-side; the failure snapshot is already
        // written server-side (item86ingSync).
        res.status(502).json({
          success: false,
          error: "Petpooja POS did not confirm the stock toggle — not synced",
        });
        return;
      }
      res.status(200).json({ success: true });
    } catch (err: any) {
      respondRouteError(res, err, staffErrorStatus(err, 500), {
        scope: "petpooja/pushStock",
        message: "Stock push failed",
        code: "STOCK_PUSH_FAILED",
      });
    }
  }
);

// ── POS-stock divergence ledger (cross-device) ─────────────────────────────
//
// The 86 flow is Firestore-first, so a failed Petpooja push leaves the app and
// the physical POS disagreeing. That disagreement is recorded here, server-side,
// so EVERY device at the outlet sees it — the old device-local ledger only ever
// told the tablet that happened to make the failed call.
//
// `pos_sync_divergences` is server-write-only (firestore.rules denies every
// client create/update/delete) and staff read it branch-scoped, which is why
// these two routes are the ONLY way a row is born or cleared: a forged row
// would aim a staff "retry" at an arbitrary POS item. Brand-or-own-branch is
// enforced inside the service (`assertBranchAccess`), the same boundary
// /petpooja/pushStock uses.
app.post(
  "/pos-sync/divergences/report",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(reportPosSyncDivergenceSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await reportPosSyncDivergence(req.body, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      // 409 = doc-id collision (a different outlet/item pair hashed onto this
      // row). Never folded into the other branch's record; surfaced instead.
      const status = err?.statusCode ?? staffErrorStatus(err, 500);
      if (status === 409) {
        res.status(409).json({ code: err?.code, error: err.message || "Divergence conflict" });
        return;
      }
      respondRouteError(res, err, status, {
        scope: "pos-sync/divergences/report",
        message: "Could not record POS divergence",
        code: "POS_DIVERGENCE_WRITE_FAILED",
        opaqueWhenUntyped: true,
      });
    }
  }
);

app.post(
  "/pos-sync/divergences/resolve",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(resolvePosSyncDivergenceSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await resolvePosSyncDivergence(req.body, req.user);
      // 200 with cleared:false for an already-cleared row: every device retries
      // independently and the second one must not be shown an error.
      res.status(200).json(result);
    } catch (err: any) {
      const status = err?.statusCode ?? staffErrorStatus(err, 500);
      if (status === 409) {
        res.status(409).json({ code: err?.code, error: err.message || "Divergence conflict" });
        return;
      }
      respondRouteError(res, err, status, {
        scope: "pos-sync/divergences/resolve",
        message: "Could not clear POS divergence",
        code: "POS_DIVERGENCE_CLEAR_FAILED",
        opaqueWhenUntyped: true,
      });
    }
  }
);

// MT-01: sandbox 5-scenario relay (dine-in KOT / modifiers / delivery GST+fee /
// cancel+discount / bulk). The cancelled scenario is refused 409 before any
// POST (no safe cancel relay - save_order would mint a live ticket). Mock
// mode reports petpoojaOrderId:null / simulated:true, never a fabricated POS
// id. branch_staff is deliberately NOT admitted (F2): this relay can print a
// live kitchen ticket, so it stays with the higher/developer roles above.
// `superadmin`/`manager` are NOT canonical staff roles (no admins row can hold
// them and no claim schema admits them); they only widened a live-POS relay.
app.post(
  "/petpooja/testRunner",
  requireAuth,
  requireRole([
    "brand_owner",
    "developer",
    "branch_owner",
  ]),
  validateBody(petpoojaTestRunnerSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { runPetpoojaTestScenario } = await loadPetpoojaTestRunner();
      const result = await runPetpoojaTestScenario(req.body, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      // 403 = zero-mock production refusal or forbidden branch access;
      // other staff errors map via staffErrorStatus, or keep err.statusCode.
      const status = err.statusCode || staffErrorStatus(err, 500);
      // Wire fix (relay catch): a 409 BLOCKED_CONFIGURATION previously lost
      // its code and gap detail in the generic { error } envelope — support
      // could not act on WHY the relay refused. Surface them safely; every
      // other failure keeps its previous generic shape (RBAC wording
      // preserved).
      if (err?.code === "BLOCKED_CONFIGURATION") {
        res.status(409).json({
          code: "BLOCKED_CONFIGURATION",
          gaps: Array.isArray(err?.petpoojaDetail) ? err.petpoojaDetail : err?.petpoojaDetail,
          error: err.message || "Petpooja test runner blocked by configuration",
        });
        return;
      }
      respondRouteError(res, err, status, {
        scope: "petpooja/testRunner",
        message: "Petpooja test runner failed",
        code: "PETPOOJA_TEST_RUNNER_FAILED",
      });
    }
  }
);

// ==========================================
// 2b. PETPOOJA PARKED-EVENT STAFF REVIEW ROUTES
// ==========================================
//
// The two `unmatched_petpooja_*` queues are written by the inbound webhook
// handlers above but had no staff reader. These routes are READ + ACK ONLY:
//
//   GET  /petpooja/unmatched                      — bounded rows from both queues
//                                                   (`?status=open|all`, default
//                                                   `open` = no terminal verdict)
//   POST /petpooja/unmatched/orders/:id/review    — record a decision on an
//   POST /petpooja/unmatched/stock/:id/review       order/stock park doc
//
// Nothing here re-applies a parked callback to an order, product or stock
// field. A true replay needs the raw vendor callback body (or vendor
// redelivery), which v1 deliberately does not fake.

/** Brand-global staff who may drain the parked-event review queue. */
const PETPOOJA_UNMATCHED_REVIEW_ROLES = ["brand_owner", "developer", "support"] as const;

/** A park row is still open until it carries a terminal review verdict. */
function isOpenUnmatchedPark(data: Record<string, any>): boolean {
  // Single source of truth: the same predicate drives the ordered read's open
  // window, so the list and this filter cannot disagree.
  return isOpenUnmatchedParkRow(data);
}

/** `open` (default) or `all`; a malformed/duplicate value is null -> 400. */
function parseUnmatchedStatusFilter(raw: unknown): "open" | "all" | null {
  if (raw === undefined) return "open";
  if (Array.isArray(raw)) return null;
  if (raw === "open" || raw === "all") return raw;
  return null;
}

/** Typed review refusals keep their status; anything else is an opaque 500. */
function unmatchedReviewHttpStatus(err: unknown): number {
  return err instanceof PetpoojaUnmatchedReviewError ? err.statusCode : 500;
}

app.get(
  "/petpooja/unmatched",
  requireAuth,
  requireRole([...PETPOOJA_UNMATCHED_REVIEW_ROLES]),
  async (req: AuthenticatedRequest, res) => {
    const filter = parseUnmatchedStatusFilter((req.query as any)?.status);
    if (filter === null) {
      res.status(400).json({ error: "Invalid status filter — use open or all" });
      return;
    }
    try {
      // Bounded reads (limit 200 each): this surface must never pull an
      // unbounded queue into memory. W7-R6-F1: the read orders by `receivedAtMs`
      // DESC and keeps paging while the requested window has room, so reviewed
      // rows can no longer consume the `open` budget and hide a newly parked
      // callback behind an id-ordered slice. `open` is pushed INTO the read (not
      // only filtered after it) for exactly that reason; legacy rows without the
      // field are still returned by the bounded legacy sweep.
      const wantOpen = filter === "open";
      const [orders, stock] = await Promise.all([
        listUnmatchedPetpoojaOrders(200, { openOnly: wantOpen }),
        listUnmatchedPetpoojaStock(200, { openOnly: wantOpen }),
      ]);
      res.status(200).json({
        orders: wantOpen ? orders.filter((row) => isOpenUnmatchedPark(row.data)) : orders,
        stock: wantOpen ? stock.filter((row) => isOpenUnmatchedPark(row.data)) : stock,
      });
    } catch (err: unknown) {
      respondRouteError(res, err, 500, {
        scope: "petpooja/unmatched",
        message: "Could not read the Petpooja review queue",
        code: "PETPOOJA_UNMATCHED_READ_FAILED",
      });
    }
  }
);

app.post(
  "/petpooja/unmatched/orders/:id/review",
  requireAuth,
  requireRole([...PETPOOJA_UNMATCHED_REVIEW_ROLES]),
  validateBody(reviewUnmatchedPetpoojaSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await reviewUnmatchedPetpoojaOrder(
        String((req.params as any)?.id ?? ""),
        String(req.user?.uid ?? ""),
        req.body ?? {}
      );
      // Bounded audit line: decision identity and verdict only — never the
      // parked payload/evidence (that stays on the server-only park doc).
      console.info(
        `[petpooja/unmatched/orders/review] id=${result.id} status=${result.status} ` +
          `alreadyReviewed=${result.alreadyReviewed}`
      );
      res.status(200).json(result);
    } catch (err: unknown) {
      respondRouteError(res, err, unmatchedReviewHttpStatus(err), {
        scope: "petpooja/unmatched/orders/review",
        message: "Could not record the review decision",
        code: "PETPOOJA_UNMATCHED_REVIEW_FAILED",
      });
    }
  }
);

app.post(
  "/petpooja/unmatched/stock/:id/review",
  requireAuth,
  requireRole([...PETPOOJA_UNMATCHED_REVIEW_ROLES]),
  validateBody(reviewUnmatchedPetpoojaSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await reviewUnmatchedPetpoojaStock(
        String((req.params as any)?.id ?? ""),
        String(req.user?.uid ?? ""),
        req.body ?? {}
      );
      console.info(
        `[petpooja/unmatched/stock/review] id=${result.id} status=${result.status} ` +
          `alreadyReviewed=${result.alreadyReviewed}`
      );
      res.status(200).json(result);
    } catch (err: unknown) {
      respondRouteError(res, err, unmatchedReviewHttpStatus(err), {
        scope: "petpooja/unmatched/stock/review",
        message: "Could not record the review decision",
        code: "PETPOOJA_UNMATCHED_REVIEW_FAILED",
      });
    }
  }
);

// ==========================================
// 3. PORTER DELIVERY ROUTES
// ==========================================

app.post("/porter/quote", optionalAuthWithRevocationCheck, quoteRateLimiter, globalQuoteGate, validateBody(porterQuoteSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const { assertDispatchReadinessIfRequired } = await loadDispatchReadiness();
    const { getDeliveryQuote } = await loadPorter();
    // The direct Porter lane must obey the SAME test-window readiness gate as
    // the dispatch router. Without it this route could call a provider while a
    // dispatch mock is active or a live host is configured, and its typed
    // refusal was previously swallowed by a hardcoded 500.
    assertDispatchReadinessIfRequired();
    const quote = await getDeliveryQuote(req.body);
    res.status(200).json(quote);
  } catch (err: any) {
    sendDispatchError(res, err, "Failed to calculate Porter quote");
  }
});

app.post(
  "/porter/book",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(porterBookSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { orderId, staffName } = req.body;
      const { bookPorterRider } = await loadPorter();
      const {
        assertDispatchReadinessIfRequired,
        assertDispatchBookingReadinessIfRequired,
      } = await loadDispatchReadiness();
      // Booking is gated separately from quoting: in the test window a real
      // rider may not be booked until the exclusion is explicitly confirmed.
      assertDispatchReadinessIfRequired();
      assertDispatchBookingReadinessIfRequired();
      const result = await bookPorterRider(
        orderId,
        staffName || req.user?.email || "Branch Staff",
        req.user
      );
      res.status(200).json(result);
    } catch (err: any) {
      sendDispatchError(res, err, "Failed to dispatch Porter rider");
    }
  }
);

app.post(
  "/porter/rebook",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(porterBookSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { orderId, staffName } = req.body;
      const {
        assertDispatchReadinessIfRequired,
        assertDispatchBookingReadinessIfRequired,
      } = await loadDispatchReadiness();
      assertDispatchReadinessIfRequired();
      assertDispatchBookingReadinessIfRequired();
      const { rebookPorterRider } = await loadPorter();
      const result = await rebookPorterRider(
        orderId,
        staffName || req.user?.email || "Branch Staff",
        req.user
      );
      res.status(200).json(result);
    } catch (err: any) {
      sendDispatchError(res, err, "Failed to re-book Porter rider");
    }
  }
);

app.post(
  "/porter/cancel",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(porterCancelSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { orderId, staffName } = req.body;
      const { cancelPorterBooking } = await loadPorter();
      const result = await cancelPorterBooking(
        orderId,
        staffName || req.user?.email || "Branch Staff",
        req.user
      );
      res.status(200).json(result);
    } catch (err: any) {
      const status =
        err.statusCode === 404 || err.statusCode === 409
          ? err.statusCode
          : staffErrorStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "porter/cancel",
        message: "Failed to cancel Porter booking",
        code: "PORTER_CANCEL_FAILED",
      });
    }
  }
);

// ==========================================
// 3b. MULTI-PROVIDER DISPATCH ROUTES (delivery_routing.md)
// ==========================================

// Typed dispatch errors carry an explicit statusCode (202/400/404/409/422/
// 502/503) so staff UI can branch on the exact failure; everything else
// falls back to staffErrorStatus. 202 = dispatch already in flight; carries
// Retry-After so the client's retry lands after the claim settles.
function dispatchErrorStatus(err: any): number {
  const known = [202, 400, 404, 409, 422, 502, 503];
  return known.includes(err?.statusCode) ? err.statusCode : staffErrorStatus(err, 500);
}

function sendDispatchError(
  res: Response,
  err: any,
  fallback: string,
  options: { publicProviderOutcomes?: boolean } = {}
): void {
  const status = dispatchErrorStatus(err);
  // FIX-H1: a 500 here means the dispatch lane crashed (no typed status, no
  // recognizable refusal). The body must not carry what the throw said.
  if (status === 500) {
    respondInternalError(res, err, {
      scope: "dispatch",
      message: fallback,
      code: "DISPATCH_FAILED",
    });
    return;
  }
  if (status === 202) {
    res.setHeader("Retry-After", String(Math.ceil((err?.retryAfterMs || 2000) / 1000)));
  }
  const extra: Record<string, any> = {};
  if (err?.attempts) extra.attempts = err.attempts;
  if (err?.providers) {
    // The quote route is anonymous: provider error text/raw bodies are for our
    // logs, never for the response. Staff routes keep the diagnostic fields.
    extra.providers = options.publicProviderOutcomes
      ? publicProviderOutcomes(err.providers)
      : err.providers;
  }
  if (err?.retryAfterMs) extra.retryAfterMs = err.retryAfterMs;
  // Carry the machine-readable code through. Without it the app sees only the
  // human message, so a typed refusal (e.g. DISPATCH_READINESS_FAILED,
  // DISPATCH_TEST_BOOKING_BLOCKED, PROVIDER_BOOK_AMBIGUOUS) is indistinguishable
  // from an opaque 500 and cannot be handled or logged precisely.
  if (typeof err?.code === "string" && err.code) extra.code = err.code;
  // P1-D: a refusal to replace an unconfirmed courier cancellation carries the
  // durable record and the staff instruction. Without them the app can only say
  // "failed", and a stale/orphan record is unrecoverable from the UI.
  if (err?.pendingCancel && typeof err.pendingCancel === "object") {
    extra.pendingCancel = err.pendingCancel;
  }
  if (typeof err?.staffActionRequired === "string" && err.staffActionRequired) {
    extra.staffActionRequired = err.staffActionRequired;
  }
  res.status(status).json({ error: err?.message || fallback, ...extra });
}

app.post("/dispatch/quote", optionalAuthWithRevocationCheck, quoteRateLimiter, globalQuoteGate, validateBody(dispatchQuoteSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const { dispatchQuote } = await loadDispatch();
    const quote = await dispatchQuote(req.body);
    const publicQuote = Array.isArray(quote?.providers)
      ? { ...quote, providers: publicQuoteOutcomes(quote.providers) }
      : quote;
    res.status(200).json(publicQuote);
  } catch (err: any) {
    sendDispatchError(res, err, "Failed to calculate dispatch quote", {
      publicProviderOutcomes: true,
    });
  }
});

app.post(
  "/dispatch/book",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(dispatchBookSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { dispatchBook } = await loadDispatch();
      const result = await dispatchBook({
        ...req.body,
        staffName: req.user?.email || req.user?.uid || "Branch Staff",
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      sendDispatchError(res, err, "Failed to dispatch order");
    }
  }
);

app.post(
  "/dispatch/rebook",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(dispatchRebookSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { dispatchRebook } = await loadDispatch();
      const result = await dispatchRebook({
        ...req.body,
        staffName: req.user?.email || req.user?.uid || "Branch Staff",
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      sendDispatchError(res, err, "Failed to rebook dispatch");
    }
  }
);

app.post(
  "/dispatch/porter-manual",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(dispatchPorterManualSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { savePorterManualBooking } = await loadDispatch();
      const result = await savePorterManualBooking({
        ...req.body,
        staffName: req.user?.email || req.user?.uid || "Branch Staff",
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      sendDispatchError(res, err, "Failed to save Porter booking");
    }
  }
);

app.post(
  "/dispatch/cancel",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(dispatchCancelSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { dispatchCancel } = await loadDispatch();
      const result = await dispatchCancel({
        orderId: req.body.orderId,
        staffName: req.user?.email || req.user?.uid || "Branch Staff",
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      sendDispatchError(res, err, "Failed to cancel dispatch");
    }
  }
);

// Staff confirmation of a dashboard cancellation (P1-D). This is the only exit
// from the DISPATCH_CANCEL_UNCONFIRMED block for providers we cannot cancel
// ourselves; the who/when is recorded on the order.
app.post(
  "/dispatch/cancel/confirm",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(dispatchCancelConfirmSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { confirmManualDispatchCancel } = await loadDispatch();
      const result = await confirmManualDispatchCancel({
        orderId: req.body.orderId,
        staffName: req.user?.email || req.user?.uid || "Branch Staff",
        note: req.body.note,
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      sendDispatchError(res, err, "Failed to confirm dispatch cancellation");
    }
  }
);

app.post("/dispatch/webhooks/borzo", requireJsonWebhookContentType, async (req, res) => {
  try {
    const { handleDispatchWebhook } = await loadDispatch();
    // Official header is X-DV-Signature (HMAC-SHA256 with the Callback Secret
    // Key); x-borzo-signature kept as a fallback for pre-doc wiring/tests.
    const signature =
      (req.headers["x-dv-signature"] as string) ||
      (req.headers["x-borzo-signature"] as string) ||
      "";
    const rawBodyBuf = (req as any).rawBody;
    const rawBody = Buffer.isBuffer(rawBodyBuf)
      ? rawBodyBuf.toString("utf8")
      : typeof rawBodyBuf === "string"
        ? rawBodyBuf
        : typeof req.body === "string"
          ? req.body
          : null;
    if (rawBody === null) {
      res.status(400).json({ error: "Missing raw webhook body", code: "MISSING_RAW_BODY" });
      return;
    }
    await handleDispatchWebhook("borzo", rawBody, signature, req.body);
    res.status(200).json({ status: "success" });
  } catch (err: any) {
    respondRouteError(res, err, err?.statusCode || staffErrorStatus(err, 500), {
      scope: "dispatch/webhooks/borzo",
      message: "Borzo webhook failed",
      code: "BORZO_WEBHOOK_FAILED",
    });
  }
});

app.post("/dispatch/webhooks/shadowfax", requireJsonWebhookContentType, async (req, res) => {
  try {
    const { handleDispatchWebhook } = await loadDispatch();
    const signature = (req.headers["x-shadowfax-signature"] as string) || "";
    const rawBodyBuf = (req as any).rawBody;
    const rawBody = Buffer.isBuffer(rawBodyBuf)
      ? rawBodyBuf.toString("utf8")
      : typeof rawBodyBuf === "string"
        ? rawBodyBuf
        : typeof req.body === "string"
          ? req.body
          : null;
    if (rawBody === null) {
      res.status(400).json({ error: "Missing raw webhook body", code: "MISSING_RAW_BODY" });
      return;
    }
    await handleDispatchWebhook("shadowfax", rawBody, signature, req.body);
    res.status(200).json({ status: "success" });
  } catch (err: any) {
    respondRouteError(res, err, err?.statusCode || staffErrorStatus(err, 500), {
      scope: "dispatch/webhooks/shadowfax",
      message: "Shadowfax webhook failed",
      code: "SHADOWFAX_WEBHOOK_FAILED",
    });
  }
});

// Defense in depth: the service already re-reads users/{uid}.active and the
// admins/{uid} registry on every counter request. The route gate additionally
// refuses a stale token whose claims no longer match any staff role.
const WALK_IN_ROLES = ["brand_owner", "developer", "branch_owner", "branch_staff"] as const;

app.post(
  "/orders/createWalkIn",
  requireAuth,
  requireRole([...WALK_IN_ROLES]),
  validateBody(createWalkInSchema),
  handleCreateWalkIn
);

// F4: the read-only counter bill the till displays and confirms. Same pricing
// builder as `/orders/createWalkIn` (walkInBill), so the preview cannot disagree
// with the charge. Writes nothing.
app.post(
  "/orders/walkInQuote",
  requireAuth,
  requireRole([...WALK_IN_ROLES]),
  validateBody(walkInQuoteSchema),
  handleWalkInQuote
);

// COD / pay-at-counter. `requireAuth` ONLY: this is the CUSTOMER lane (a
// customer placing a cash order), and the service owns ownership, branch
// resolution, catalog pricing and the branch's COD switch/ceiling. Staff
// counter orders stay on /orders/createWalkIn above.
app.post(
  "/orders/createCashOrder",
  requireAuth,
  validateBody(createCashOrderSchema),
  handleCreateCashOrder
);

// Online checkout draft: the ONLY client-authorised way to birth an order.
// The server resolves ownership, storefront/branch state, address, quote,
// catalogue pricing and coupon eligibility before writing the pending doc.
app.post(
  "/orders/createOnlineDraft",
  requireAuth,
  validateBody(onlineDraftRouteSchema),
  handleCreateOnlineDraft
);

app.post(
  "/orders/bumpStatus",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(orderBumpSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await bumpOrderStatus({
        ...req.body,
        // Attribution for the rider cancellation an order cancel may owe (P1-E):
        // the order document must name the staff member who closed it.
        staffName: req.user?.email || req.user?.uid || undefined,
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      // Scoped mapping (bumpRouteErrors): documented 400/403/404/409 refusals
      // keep their status and machine-readable code; anything else stays the
      // staff fallback (500) without widening what the body leaks.
      const { status, body } = bumpStatusErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

// Staff open/close for an outlet (owner rule C, fix wave 2026-11-20).
//
// Why a SERVER route: the gate customers read is `stores|admin_stores .isOpen`,
// and Firestore rules deny every branch role that write (`stores/{id}` is
// brand-owner only; the `admin_stores` branch arm allows eight metadata keys and
// `isOpen` is not one of them). A client-side "save" could therefore only move
// `branches/{id}.acceptingOrdersStatus`, which NO ordering path reads — the
// reported bug where staff closed the outlet and customers kept ordering.
//
// `assertBranchAccess` inside the service makes the answer the same for both
// directions: a brand admin may flip any outlet, a branch role only its own.
// A refusal maps to the status the message implies (401 unauthorized, 403
// forbidden, 409 for an unlinked/ambiguous storefront) — never a silent 200.
app.post(
  "/stores/setOperatingStatus",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(storeOperatingStatusSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await setStaffStoreStatus({
        branchId: req.body.branchId,
        status: req.body.status,
        reason: req.body.reason,
        caller: req.user,
      });
      res.status(200).json(result);
    } catch (err: any) {
      // Only the service's authored storefront/denial messages speak. Every
      // other throw is a 500 with a fixed body; the raw error is logged.
      const { status, body } = operatingStatusErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

// F24: the customer-owned cancellation path.
//
// `requireAuth` ONLY. This is deliberately NOT `requireRole(...)`: adding a
// customer role to the staff list would expose the staff status API
// (`/orders/bumpStatus`) — branch scope, staff audit trail, DELIVERY_OTP gate —
// to customers. Ownership and the cancellable window are proved inside
// `cancelOrderAsCustomer`'s transaction instead.
app.post(
  "/orders/customerCancel",
  requireAuth,
  validateBody(customerCancelSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await cancelOrderAsCustomer({
        orderId: req.body.orderId,
        // The verified token identity — never the body.
        uid: req.user!.uid,
        reason: req.body.reason,
      });
      res.status(200).json(result);
    } catch (err: any) {
      // Same scoped mapping as the staff bump: documented 400/403/404/409
      // refusals keep their status and machine-readable code.
      const { status, body } = bumpStatusErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

// Customer order ratings.
//
// `requireAuth` ONLY, for the same reason as /orders/customerCancel: a role gate
// here would be a staff gate, and ownership is proved inside the service
// transaction. Guest identities (Firebase anonymous auth) are refused 403 — an
// unauthenticated request is already answered 401 by requireAuth.
//
// DELIBERATELY NOT ENROLLED in the App Check allowlist: the customer app posts
// through the same bearer-only `httpClient` as the cancel path, so enrolling it
// would 403 every rating the day APP_CHECK_ENFORCEMENT flips to true. Enrol it
// in the commit that starts sending X-Firebase-AppCheck from the rating client.
app.post(
  "/orders/rate",
  requireAuth,
  validateBody(orderRatingSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      if (isAnonymousAuthUser(req.user)) {
        res.status(403).json({
          code: "GUEST_NOT_ALLOWED",
          error: "Sign in to rate an order.",
        });
        return;
      }
      const result = await createOrderRating({
        orderId: req.body.orderId,
        // The verified token identity — never the body.
        uid: req.user!.uid,
        stars: req.body.stars,
        tags: req.body.tags,
        comment: req.body.comment,
        // The service repeats the guest gate so a direct caller cannot skip it.
        isAnonymous: isAnonymousAuthUser(req.user),
      });
      res.status(200).json({ ok: true, rating: result.rating });
    } catch (err: any) {
      // Documented refusals keep their status and machine-readable code; an
      // unknown failure is an opaque 500 with no internal detail in the body.
      const status =
        err.statusCode === 400 ||
        err.statusCode === 401 ||
        err.statusCode === 403 ||
        err.statusCode === 404 ||
        err.statusCode === 409
          ? err.statusCode
          : 500;
      respondRouteError(res, err, status, {
        scope: "orders/rate",
        message: "Failed to record the rating",
        code: "RATING_FAILED",
        extra: { ...(err?.code ? { code: err.code } : {}) },
      });
    }
  }
);

// Customer WhatsApp order-alert opt-in (server-stamped consent evidence).
//
// `requireAuth` ONLY, for the same reason as /orders/customerCancel: a role gate
// here would be a staff gate. Canonical ownership and the consent stamp are
// written inside `setOrderWhatsappOptIn`'s transaction; the client never
// supplies `whatsappOptInAt` or a customerId. Guests (Firebase anonymous auth)
// are refused 403. Enrolled in the App Check list above (mirroring /orders/rate)
// because `ordersService.setWhatsappOptIn` posts through `httpClient` to
// `defaultFunctionsBase()`, where `authSetup` attaches X-Firebase-AppCheck.
app.post(
  "/orders/whatsappOptIn",
  requireAuth,
  orderWhatsappOptInLimiter,
  validateBody(whatsappOptInSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      if (isAnonymousAuthUser(req.user)) {
        res.status(403).json({
          code: "GUEST_NOT_ALLOWED",
          error: "Sign in to manage WhatsApp updates.",
        });
        return;
      }
      const result = await setOrderWhatsappOptIn({
        customerId: req.user!.uid,
        orderId: req.body.orderId,
        optIn: req.body.optIn,
        isAnonymous: isAnonymousAuthUser(req.user),
      });
      res.status(200).json(result);
    } catch (err: any) {
      // Typed service refusals (400/403/404) keep their status and code; an
      // unknown failure is an opaque 500 via respondRouteError.
      const status =
        typeof err?.statusCode === "number" && [400, 403, 404].includes(err.statusCode)
          ? err.statusCode
          : 500;
      respondRouteError(res, err, status, {
        scope: "orders/whatsappOptIn",
        message: "Failed to update WhatsApp preference",
        code: "WHATSAPP_OPT_IN_FAILED",
        extra: { ...(typeof err?.code === "string" ? { code: err.code } : {}) },
      });
    }
  }
);

app.post("/porter/webhook", requireJsonWebhookContentType, async (req, res) => {
  try {
    const { handlePorterWebhook } = await loadPorter();
    const signature = req.headers["x-porter-signature"] as string;
    const rawBodyBuf = (req as any).rawBody;
    const rawBody = Buffer.isBuffer(rawBodyBuf)
      ? rawBodyBuf.toString("utf8")
      : typeof rawBodyBuf === "string"
        ? rawBodyBuf
        : typeof req.body === "string"
          ? req.body
          : null;
    if (rawBody === null) {
      res.status(400).json({ error: "Missing raw webhook body", code: "MISSING_RAW_BODY" });
      return;
    }
    await handlePorterWebhook(rawBody, signature, req.body);
    res.status(200).json({ status: "success" });
  } catch (err: any) {
    // F1: auth failures (bad signature → 401) must not 500 — Porter would
    // retry a permanently-invalid request forever and ops sees a fake outage.
    // statusCode passthrough first (the handler sets 401 explicitly);
    // staffErrorStatus covers message-prefixed errors as fallback.
    respondRouteError(res, err, (err as any)?.statusCode || staffErrorStatus(err, 500), {
      scope: "porter/webhook",
      message: "Porter webhook failed",
      code: "PORTER_WEBHOOK_FAILED",
    });
  }
});

app.post("/orders/deliveryOtp",
  requireAuth,
  validateBody(deliveryOtpSchema),
  async (req: AuthenticatedRequest, res) => {
    // Deliberately no requireRole(customer): that helper has a brand bypass.
    res.set("Cache-Control", "no-store, private");
    try {
      res.status(200).json(await getOwnerDeliveryOtp(req.body.orderId, req.user));
    } catch (error: unknown) {
      if (error instanceof DeliveryOtpError) {
        res.status(error.statusCode).json({ code: error.code, error: error.message });
      } else {
        res.status(500).json({ error: "Delivery code could not be read" });
      }
    }
  }
);

app.post("/orders/verifyDeliveryOtp",
  // Staff-only: the OTP is a customer-possession secret read off the customer
  // screen. Anonymous verification would let anyone burn attempts or flip an
  // order to DELIVERED with a guessed 4-digit code.
  //
  // Middleware ordering (403 vs 429): `otpIpLimiter` (coarse 100/15 min per-IP
  // ceiling), `otpAttemptLimiter`, and `globalOtpGate` (strict 20/15 min
  // per-uid cap) sit AFTER `requireAuth` (which populates `req.user` and rejects
  // anonymous callers with 401 before touching `rate_limits`) and BEFORE
  // `requireRole` (which reads `admins/{uid}` / `users/{uid}`). Rotating
  // accounts from one IP is bounded at 100 requests before spending per-uid
  // Firestore reads, while a valid non-staff or suspended token receives 403
  // for its first 20 attempts and 429 (`OTP_RATE_LIMITED`) once exhausted.
  // Which roles may succeed is unchanged because `requireRole` still gates the
  // handler.
  //
  // S2: 100/15 min per-IP coarse guard + 20 attempts/15 min/authenticated uid
  // ahead of `requireRole` and body validation so a flood is refused without
  // spending Firestore reads or reaching the OTP service, while one non-staff
  // caller behind a shared NAT cannot burn the staff budget. The service's own
  // per-order lockout is untouched and remains the authoritative guard.
  requireAuth,
  otpIpLimiter,
  otpAttemptLimiter,
  globalOtpGate,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(verifyDeliveryOtpSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const staffName = req.user?.email || req.user?.uid || "Branch Staff";
      const { verifyDeliveryOtp } = await loadPorter();
      const result = await verifyDeliveryOtp({ ...req.body, staffName, caller: req.user });
      res.status(200).json(result);
    } catch (err: any) {
      if (err instanceof DeliveryOtpError) {
        res.status(err.statusCode).json({ code: err.code, error: err.message });
      } else {
        res.status(staffErrorStatus(err, 500)).json({ error: "OTP verification failed" });
      }
    }
  }
);

app.post(
  "/orders/manualDispatch",
  requireAuth,
  requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"]),
  validateBody(manualDispatchSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const staffName = req.user?.email || req.user?.uid || "Branch Staff";
      const { manualBranchDispatch } = await loadPorter();
      const result = await manualBranchDispatch({ ...req.body, staffName, caller: req.user });
      res.status(200).json(result);
    } catch (err: any) {
      // Typed refusals keep their status AND machine-readable code: the in-house
      // lane now shares the dispatch ownership guards, so DISPATCH_CANCEL_UNCONFIRMED
      // / DISPATCH_RECONCILIATION_REQUIRED / DISPATCH_LOCKED must reach the Partner
      // app the same way /dispatch/book returns them (a bare 500 hides why the
      // rider cannot be assigned).
      sendDispatchError(res, err, "Manual dispatch failed");
    }
  }
);

// ==========================================
// 3c. FRANCHISE SETTLEMENT ROUTES (owner decision 2026-11-20)
// ==========================================
//
// Month-end statements per branch: online money collected centrally, the 5% +
// GST brand commission on online, completed cash and completed branch-UPI
// counter sales (the counter one is a separate line, 2026-12-06 r3), the
// owner-confirmed (Aditya Dave, WhatsApp 2026-12-07: "bear by franchise
// payout" and month-end cash commission "yes") 2.36% Razorpay gateway fee
// charged to the branch on the online net after refunds, cash the branch
// already holds, and recovery of the
// customer-paid courier fees the brand fronted (online and, since 2026-12-06,
// on completed cash deliveries and branch-UPI counter sales). The app moves NO
// money: "mark as paid" records a reference + date only.
//
// Read scope is enforced in the service (rules can only see one document's own
// fields): a brand role sees every branch, a branch owner only its own branch.
// Generation and the paid state are brand-only.

app.post(
  "/settlements/generate",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  validateBody(settlementGenerateSchema),
  async (req: AuthenticatedRequest, res) => {
    const { generateSettlementStatementLocked } = await loadSettlements();
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    try {
      const statement = await generateSettlementStatementLocked({
        branchId: req.body.branchId,
        monthKey: req.body.monthKey,
        caller: await settlementCaller(req.user),
        source: "on_demand",
      });
      res.status(201).json(statement);
    } catch (err: any) {
      const { status, body } = settlementErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

app.post(
  "/settlements/list",
  requireAuth,
  // F06: settlement reads are staff-only AND suspension-gated. `requireRole`
  // is the only path that consults `users/{uid}.active`, so without it a
  // suspended branch_owner who signed in again could still dump statements.
  // Brand admins pass the guard; branch_owner is the scoped reader.
  requireRole(["branch_owner"]),
  validateBody(settlementListSchema),
  async (req: AuthenticatedRequest, res) => {
    const { listSettlements } = await loadSettlements();
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    try {
      const statements = await listSettlements({
        caller: await settlementCaller(req.user),
        monthKey: req.body.monthKey,
        branchId: req.body.branchId,
        allVersions: req.body.allVersions === true,
      });
      res.status(200).json({ monthKey: req.body.monthKey, statements });
    } catch (err: any) {
      const { status, body } = settlementErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

app.post(
  "/settlements/csv",
  requireAuth,
  // Same suspension gate as /settlements/list: the CSV is the same data.
  requireRole(["branch_owner"]),
  validateBody(settlementCsvSchema),
  async (req: AuthenticatedRequest, res) => {
    const { exportSettlementsCsv } = await loadSettlements();
    const { sendCsvDownload, settlementCaller, settlementErrorResponse } =
      await loadSettlementRoutes();
    try {
      const { filename, csv } = await exportSettlementsCsv({
        caller: await settlementCaller(req.user),
        monthKey: req.body.monthKey,
        branchId: req.body.branchId,
      });
      sendCsvDownload(res, filename, csv);
    } catch (err: any) {
      const { status, body } = settlementErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

app.get(
  "/settlements/captureIssues",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const { assertBrand } = await loadSettlements();
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    const { listCaptureIssues } = await loadCaptureRecovery();
    try {
      assertBrand(await settlementCaller(req.user), "list capture issues");
      res.status(200).json(await listCaptureIssues());
    } catch (err: any) { const { status, body } = settlementErrorResponse(err); res.status(status).json(body); }
  }
);

app.post(
  "/settlements/resolveCapture",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    const { assertBrand } = await loadSettlements();
    const { resolveCaptureManually } = await loadCaptureRecovery();
    try {
      const caller = await settlementCaller(req.user);
      assertBrand(caller, "resolve a capture manually");
      const parsed = settlementResolveCaptureSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return void res.status(400).json({ code: "invalid_request" });
      }
      const { orderId, razorpayPaymentId, capturedAtMs, reason, istMonthKey } = parsed.data;
      const result = await resolveCaptureManually({
        orderId, paymentId: razorpayPaymentId, capturedAtMs, istMonthKey, reason: reason.trim(), caller: caller!,
      });
      res.status(result.ok ? 200 : result.status ?? 400).json(result);
    } catch (err: any) { const { status, body } = settlementErrorResponse(err); res.status(status).json(body); }
  }
);

app.post(
  "/settlements/resolveNotCaptured",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    const { assertBrand } = await loadSettlements();
    const { resolveCaptureNotCaptured } = await loadCaptureRecovery();
    try {
      const caller = await settlementCaller(req.user);
      assertBrand(caller, "close a payment the provider did not capture");
      const parsed = settlementResolveNotCapturedSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return void res.status(400).json({ code: "invalid_request" });
      }
      const { orderId, razorpayPaymentId, reason } = parsed.data;
      const result = await resolveCaptureNotCaptured({ orderId, paymentId: razorpayPaymentId, reason: reason.trim(), caller: caller! });
      res.status(result.ok ? 200 : result.status ?? 400).json(result);
    } catch (err: any) { const { status, body } = settlementErrorResponse(err); res.status(status).json(body); }
  }
);

app.post(
  "/settlements/reconcileCaptureMonth",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    const { assertBrand } = await loadSettlements();
    const { reconcileCaptureMonth } = await loadCaptureRecovery();
    try {
      const caller = await settlementCaller(req.user);
      assertBrand(caller, "reconcile a capture month");
      const parsed = settlementReconcileCaptureMonthSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return void res.status(400).json({ code: "invalid_request" });
      }
      const { orderId, keepMonth, reason } = parsed.data;
      const result = await reconcileCaptureMonth({ orderId, keepMonth, reason: reason.trim(), caller: caller! });
      res.status(result.ok ? (result.regenerationPending ? 202 : 200) : result.status ?? 400).json(result);
    } catch (err: any) { const { status, body } = settlementErrorResponse(err); res.status(status).json(body); }
  }
);

app.post(
  "/settlements/retryCaptureRegeneration",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const { assertBrand } = await loadSettlements();
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    const { retryCaptureRegeneration } = await loadCaptureRecovery();
    try {
      const caller = await settlementCaller(req.user);
      assertBrand(caller, "retry capture regeneration");
      const parsed = settlementRetryCaptureRegenerationSchema.safeParse(req.body ?? {});
      if (!parsed.success) return void res.status(400).json({ code: "invalid_request" });
      const result = await retryCaptureRegeneration(parsed.data.orderId, caller!);
      res.status(result.ok ? (result.regenerationPending ? 202 : 200) : result.status ?? 400).json(result);
    } catch (err: any) { const { status, body } = settlementErrorResponse(err); res.status(status).json(body); }
  }
);

app.post(
  "/settlements/markPaid",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  validateBody(settlementMarkPaidSchema),
  async (req: AuthenticatedRequest, res) => {
    const { markSettlementPaid } = await loadSettlements();
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    try {
      const result = await markSettlementPaid({
        statementId: req.body.statementId,
        reference: req.body.reference,
        paidOn: req.body.paidOn,
        note: req.body.note,
        settledNetPaise: req.body.settledNetPaise,
        caller: await settlementCaller(req.user),
      });
      res.status(200).json(result);
    } catch (err: any) {
      const { status, body } = settlementErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

app.post(
  "/settlements/resolveReferenceConflict",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  validateBody(settlementResolveReferenceConflictSchema),
  async (req: AuthenticatedRequest, res) => {
    const { resolveSettlementReferenceConflict } = await loadSettlements();
    const { settlementCaller, settlementErrorResponse } = await loadSettlementRoutes();
    try {
      const result = await resolveSettlementReferenceConflict({
        payoutId: req.body.payoutId,
        reason: req.body.reason,
        confirm: req.body.confirm,
        caller: await settlementCaller(req.user),
      });
      res.status(200).json(result);
    } catch (err: any) {
      const { status, body } = settlementErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

app.post(
  "/settlements/payout",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  validateBody(settlementPayoutSchema),
  async (req: AuthenticatedRequest, res) => {
    const { initiateSettlementPayout, payoutErrorResponse } = await loadPayouts();
    const { settlementCaller } = await loadSettlementRoutes();
    try {
      const result = await initiateSettlementPayout({
        statementId: req.body.statementId,
        caller: await settlementCaller(req.user),
      });
      res.status(200).json(result);
    } catch (err: any) {
      const { status, body } = payoutErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

app.get(
  "/settlements/payoutStatus",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const { getPayoutStatus, payoutErrorResponse } = await loadPayouts();
    const { settlementCaller } = await loadSettlementRoutes();
    try {
      const { payoutStatusQuerySchema } = await import("./core/validation");
      const parsedQuery = payoutStatusQuerySchema.safeParse(req.query ?? {});
      if (!parsedQuery.success) {
        res.status(400).json({
          code: "PAYOUT_QUERY_INVALID",
          error: "Invalid payout status query parameters",
        });
        return;
      }
      const { statementId, branchId, monthKey, payoutId } = parsedQuery.data;
      const result = await getPayoutStatus({
        caller: await settlementCaller(req.user),
        statementId,
        branchId,
        monthKey,
        payoutId,
      });
      res.status(200).json(result);
    } catch (err: any) {
      const { status, body } = payoutErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

app.post(
  "/settlements/payout/releaseStaleClaim",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  async (req: AuthenticatedRequest, res) => {
    const { releaseStaleSettlementPayoutClaim, payoutErrorResponse } = await loadPayouts();
    const { settlementCaller } = await loadSettlementRoutes();
    try {
      const parsed = settlementReleaseStaleClaimSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return void res.status(400).json({ error: "Invalid request body" });
      }
      const result = await releaseStaleSettlementPayoutClaim({
        caller: await settlementCaller(req.user),
        payoutId: parsed.data.payoutId,
        payoutRecordId: parsed.data.payoutRecordId,
        confirm: parsed.data.confirm,
      });
      res.status(200).json(result);
    } catch (err: any) {
      const { status, body } = payoutErrorResponse(err);
      res.status(status).json(body);
    }
  }
);

// ==========================================
// 4. SUPPORT TICKETING & ESCALATOR ROUTES
// ==========================================

/**
 * Ticket refusals on create/message/escalate are DOCUMENTED typed errors
 * (400/403/404/409 from tickets.service, 429 rate-limit refusals, plus a
 * possible 503): they must keep their status and machine-readable code exactly
 * like /tickets/resolve does via ticketErrorResponse. Answering every refusal
 * as an opaque 500 made a deliberate "not your ticket" 403 (or a missing
 * ticket's 404, or a spam-guard 429) indistinguishable from a crash — clients
 * retried forbidden writes and ops paged on non-outages. Untyped throws still
 * collapse to the fixed 500 surface via respondRouteError.
 */
function respondTicketRouteError(
  res: Response,
  err: any,
  scope: string,
  message: string,
  code: string
): void {
  const status = [400, 403, 404, 409, 429, 503].includes(err?.statusCode)
    ? err.statusCode
    : staffErrorStatus(err, 500);
  respondRouteError(res, err, status, {
    scope,
    message,
    code,
    extra: { ...(typeof err?.code === "string" && err.code ? { code: err.code } : {}) },
    opaqueWhenUntyped: true,
  });
}

app.post(
  "/tickets/create",
  ticketCreateLimiter,
  requireAuthWithStaffRegistryScope,
  validateBody(createTicketSchema),
  // Evidence URLs must point into OUR bucket under the caller's own folder —
  // 400 before any write. See modules/tickets/evidenceUrls.ts for the rule and
  // the reason (arbitrary URLs made the partner console an open image oracle).
  requireCallerBoundEvidence,
  async (req: AuthenticatedRequest, res) => {
    try {
      const customerId = req.user?.uid || req.body.customerId;
      // Bind the verified caller so customerId cannot be stamped for another
      // user and per-customer spam guards key on the real uid.
      const result = await createTicket({ ...req.body, customerId, caller: req.user });
      res.status(200).json(result);
    } catch (err: any) {
      respondTicketRouteError(res, err, "tickets/create", "Failed to create support ticket", "TICKET_CREATE_FAILED");
    }
  }
);

// POST /support/feedback — the customer Help screen's star rating + comment.
// The app previously posted to /v1/support/feedback, which never existed, so
// feedback was dropped silently. customerId is taken from the verified token
// ONLY (the body has no customerId field), so a caller cannot file feedback as
// someone else. Written with the Admin SDK; firestore.rules default-denies
// client access to support_feedback.
//
// SEC-11 (A3 finding 6): the optional `orderId` used to be written verbatim, so
// any signed-in caller could attach feedback to ANY order id — polluting the
// per-order support trail and probing which ids exist. It is now verified: the
// order must exist and belong to the caller, otherwise the request is refused
// with 403 and NOTHING is written. A missing orderId still records null.
app.post(
  "/support/feedback",
  requireAuth,
  validateBody(supportFeedbackSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const customerId = req.user?.uid;
      if (!customerId) {
        // requireAuth should have refused already; belt and braces so a
        // missing uid can never write an unattributed feedback row.
        res.status(401).json({ error: "Sign in required" });
        return;
      }
      // Lazy import matches every other route here (see /config/app): the
      // Admin app is initialised once in core/firebase.
      const { db } = await import("./core/firebase");

      const requestedOrderIdRaw =
        typeof req.body.orderId === "string" && req.body.orderId.trim()
          ? req.body.orderId.trim()
          : null;
      if (requestedOrderIdRaw && !isValidFirestoreDocId(requestedOrderIdRaw)) {
        res.status(400).json({ error: "Invalid orderId", code: "INVALID_ORDER_ID" });
        return;
      }

      // IDEMPOTENCY (retry safety). A feedback POST that COMMITTED but whose
      // response was lost used to look identical to one that never arrived, so
      // the customer's retry wrote a second row. With a client key the document
      // id is derived from sha256(customerId + ":" + key), so retries converge
      // on ONE row and another account's identical key can never hit this one.
      // Absent key = the legacy clock-based id, unchanged.
      let idempotencyKey: string | null;
      try {
        idempotencyKey = normalizeIdempotencyKey(req.body.idempotencyKey, "Feedback");
      } catch {
        // Malformed key is the caller's fault and must be a 400, never a 500.
        res.status(400).json({
          error: "Invalid idempotency key",
          code: "IDEMPOTENCY_KEY_INVALID",
        });
        return;
      }

      const requestedOrderId = requestedOrderIdRaw;

      const id = idempotencyKey
        ? deriveIdempotentDocId("fb", customerId, idempotencyKey)
        : `fb_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const feedbackRef = db.collection("support_feedback").doc(id);

      if (idempotencyKey) {
        // Replay of an already-committed submission: answer with the same id
        // and write nothing. The stored row already carries the order that was
        // ownership-checked when it was first recorded, so a since-deleted
        // order cannot turn a retry into a 403 for feedback that exists.
        const existing = await feedbackRef.get();
        if (existing.exists) {
          // Replay is only the SAME submission: a reused key with different
          // content must not be answered as "already submitted" (the row the
          // operator believes was stored never was).
          const stored = (existing.data() || {}) as Record<string, unknown>;
          const samePayload =
            Number(stored.rating) === Number(req.body.rating) &&
            String(stored.comment ?? "") === String(req.body.comment ?? "") &&
            (stored.orderId ?? null) === (requestedOrderId ?? null);
          if (!samePayload) {
            res.status(409).json({
              error: "That idempotency key was already used for a different feedback submission.",
              code: "IDEMPOTENCY_CONFLICT",
            });
            return;
          }
          res.status(201).json({ id, idempotentReplay: true });
          return;
        }
      }

      if (requestedOrderId) {
        const orderSnap = await db.collection("orders").doc(requestedOrderId).get();
        const order = orderSnap?.exists ? orderSnap.data() : null;
        // Canonical ownership (same rule as customerCancel): `customerId` owns,
        // `userId` is only the legacy fallback when `customerId` is absent. The
        // OR this replaced let a stale/disagreeing alias file feedback on an
        // order that was not its own.
        const owns = !!order && isOrderOwnedByCanonicalUid(order, customerId);
        if (!owns) {
          // Same answer for "no such order" and "someone else's order": the
          // caller learns nothing about which ids exist.
          res.status(403).json({
            error: "That order is not on your account — feedback was not recorded.",
            code: "FEEDBACK_ORDER_FORBIDDEN",
          });
          return;
        }
      }

      const feedbackData = {
        id,
        customerId,
        rating: req.body.rating,
        comment: req.body.comment ?? "",
        orderId: requestedOrderId,
        createdAt: FieldValue.serverTimestamp(),
      };

      if (idempotencyKey) {
        // create-if-absent so two concurrent attempts of the same key converge
        // on one row (the loser reads the winner's document).
        const hasTransaction = typeof (db as any).runTransaction === "function";
        if (hasTransaction) {
          await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
            const snap = await tx.get(feedbackRef);
            if (snap.exists) return;
            tx.set(feedbackRef, feedbackData);
          });
        } else {
          // Non-Firestore shim: best-effort check-then-set (no atomicity).
          const snap = await feedbackRef.get();
          if (!snap.exists) await feedbackRef.set(feedbackData);
        }
      } else {
        await feedbackRef.set(feedbackData);
      }
      res.status(201).json({ id });
    } catch (err: any) {
      respondInternalError(res, err, {
        scope: "support/feedback",
        message: "Failed to record feedback",
        code: "FEEDBACK_WRITE_FAILED",
      });
    }
  }
);

app.post(
  "/tickets/message",
  ticketMessageLimiter,
  requireAuthWithStaffRegistryScope,
  validateBody(ticketMessageSchema),
  async (req: AuthenticatedRequest, res) => {
  try {
    // Role is derived from auth claims ONLY. The old req.body.senderRole
    // fallback let any authed caller post as any role to any ticket
    // (Loop 57/58 adversarial finding) — the service enforces visibility.
    const senderId = req.user?.uid || req.body.senderId;
    const senderRole = (req.user as any)?.role || "customer";
    const caller = req.user
      ? {
          uid: req.user.uid,
          role: (req.user as any)?.role as string | undefined,
          branchIds: (req.user as any)?.branchIds as string[] | undefined,
        }
      : undefined;
    const result = await addTicketMessage({ ...req.body, senderId, senderRole, caller });
    res.status(200).json(result);
  } catch (err: any) {
    respondTicketRouteError(res, err, "tickets/message", "Failed to add message", "TICKET_MESSAGE_FAILED");
  }
});

// Ticket resolve routes: surface the service's DOCUMENTED refusals (400/403/
// 404/409 lease/already-resolved, 503 busy-retry) with their machine-readable
// `code` — a typed "another staff member is resolving this" REFUSAL used to
// surface as a bare 500 with no code, indistinguishable from a crash. Same
// posture as sendDispatchError for the dispatch routes. The mapping itself is
// unit-tested in modules/tickets/ticketRouteErrors.ts.
app.post(
  "/tickets/resolve",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner"]),
  validateBody(resolveTicketSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const resolvedBy = req.user?.uid || req.body.resolvedBy;
      // Loop 7: pass the authenticated caller so the in-function staff +
      // branch guards actually execute (never rely on req.body roles).
      const caller = req.user
        ? {
            uid: req.user.uid,
            role: (req.user as any)?.role as string | undefined,
            branchIds: (req.user as any)?.branchIds as string[] | undefined,
          }
        : undefined;
      const result = await resolveTicket({ ...req.body, resolvedBy, caller });
      res.status(200).json(result);
    } catch (err: any) {
      const { status, body } = ticketErrorResponse(err, "Failed to resolve ticket");
      res.status(status).json(body);
    }
  }
);

app.post(
  "/tickets/escalate",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"]),
  validateBody(escalateTicketSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const escalatedBy = req.user?.uid || req.body.escalatedBy;
      // Loop 7: same caller passthrough as /tickets/resolve (see above).
      const caller = req.user
        ? {
            uid: req.user.uid,
            role: (req.user as any)?.role as string | undefined,
            branchIds: (req.user as any)?.branchIds as string[] | undefined,
          }
        : undefined;
      const result = await escalateTicket({ ...req.body, escalatedBy, caller });
      res.status(200).json(result);
    } catch (err: any) {
      respondTicketRouteError(res, err, "tickets/escalate", "Failed to escalate ticket", "TICKET_ESCALATE_FAILED");
    }
  }
);

// Non-money ticket resolution note (staff-only, branch-scoped, timeline-
// appended). Money actions stay on /tickets/resolve; this route must never
// move funds.
app.post(
  "/tickets/resolveNote",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner"]),
  validateBody(resolveNoteSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await resolveTicketNote({ ...req.body, caller: req.user });
      res.status(200).json(result);
    } catch (err: any) {
      const { status, body } = ticketErrorResponse(err, "Failed to resolve ticket");
      res.status(status).json(body);
    }
  }
);

// Staff Grill-Coins compensation. Branch-scoped server-side: the partner app
// must never write loyaltyPoints directly (rules forbid non-brand writes, and
// local-only "success" toasts were compensating nobody).
app.post(
  "/customers/adjustCoins",
  requireAuth,
  requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"]),
  validateBody(adjustCoinsSchema),
  async (req: AuthenticatedRequest, res) => {
    if (!config.loyalty.redemptionEnabled) {
      res.status(409).json({
        code: "COIN_REDEMPTION_DISABLED",
        error: "Grill-Coins redemption and adjustments are disabled.",
      });
      return;
    }
    try {
      const result = await adjustCustomerCoins(
        req.body,
        req.user,
        req.get("idempotency-key") ?? req.get("x-idempotency-key") ?? undefined
      );
      res.status(200).json(result);
    } catch (err: any) {
      // Typed service refusals (missing key, unresolved/out-of-scope branch,
      // foreign order) carry their own 4xx status; `staffErrorStatus` only
      // recognises message prefixes and would turn them into a 500.
      respondRouteError(res, err, err?.statusCode || staffErrorStatus(err, 500), {
        scope: "customers/adjustCoins",
        message: "Failed to adjust Grill Coins",
        code: "ADJUST_COINS_FAILED",
      });
    }
  }
);

// ==========================================
// 5. FCM NOTIFICATIONS & AUTH ROUTES
// ==========================================

app.post(
  "/notifications/dispatch",
  requireAuth,
  notificationsDispatchLimiter,
  requireRole([
    "brand_owner",
    "developer",
    "support",
    "regional_manager",
    "branch_owner",
    "branch_staff",
  ]),
  validateBody(dispatchNotificationSchema),
  validateBody(dispatchNotificationSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    // Persistent cross-instance per-uid quota on top of the per-instance MemoryStore
    // limiter so 20 Cloud Function instances cannot multiply push fan-out to 400/15m.
    try {
      const uid = (req as AuthenticatedRequest).user?.uid ?? rateLimitClientKey(req);
      const verdict = await consumeGlobalRateLimit({
        key: `notifications-dispatch:${uid}`,
        limit: 20,
        windowMs: 15 * 60 * 1000,
      });
      if (!verdict.allowed) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1000))));
        res.status(429).json({ error: "Too many notification dispatches, please try again later", code: "RATE_LIMITED" });
        return;
      }
    } catch {
      // Same policy as globalQuoteGate: keep serving on a counter-store blip since
      // notificationsDispatchLimiter (per-instance) already admitted the request.
    }
    next();
  },
  async (req: AuthenticatedRequest, res) => {
    try {
      // Topic/token validation already done by schema; enforce role scoping.
      const { topic, token, title, body, data, purpose } = req.body as {
        topic?: string;
        token?: string;
        title: string;
        body: string;
        data?: Record<string, string>;
        purpose?: "operational" | "orderUpdates" | "supportReplies";
      };
      const caller = await resolveTopicCaller(req.user as any);
      // The server-resolved caller is authoritative; the token claim is the
      // fallback for the downstream role matrix / audit actor.
      const role = caller.role ?? ((req.user as any)?.role as string | undefined);
      if (topic) {
        // Topic PUBLISH authority is NOT the subscribe allowlist: receiving
        // a topic never implied the right to fan copy out to it (branch
        // staff could previously publish arbitrary title/body/data to the
        // global tickets_escalated/superadmins audiences). authorizeHttp-
        // TopicPublish confines HTTP publishes to brand/support globals,
        // own-branch topics for branch-scoped roles, and allowlisted data
        // keys. Every denial is the same generic 403 (no scope oracle);
        // every accepted publish is audited below.
        const decision = authorizeHttpTopicPublish(caller, topic, data);
        if (!decision.allowed) {
          res.status(403).json({ error: "Forbidden" });
          return;
        }
        if (req.user?.uid) {
          await auditTopicDispatch({
            actorUid: req.user.uid,
            role,
            topic,
            branchId: decision.branchId ?? null,
            dataType: typeof data?.type === "string" ? data.type : null,
          });
        }
        const success = await dispatchFCM({
          topic,
          title,
          body,
          data,
          purpose: "operational",
          actor: { uid: req.user?.uid, role, trusted: true },
        });
        res.status(200).json({ success });
        return;
      }

      // Token path (§3): resolve the ledger owner, then apply the role matrix.
      // Every denial is the same generic body — no existence oracle.
      // Same HTTP data-key allowlist as the topic path: direct token sends must
      // not smuggle click_action/URL/unknown payload keys to a device.
      if (!areHttpDispatchDataKeysAllowed(data)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      const target = await resolveDispatchTarget(token as string);
      const decision = authorizeDispatch({
        caller: {
          uid: req.user?.uid,
          role,
          branchIds: Array.isArray((req.user as any)?.branchIds)
            ? ((req.user as any).branchIds as string[])
            : [],
          isBrandAdmin: (req.user as any)?.isBrandAdmin === true,
        },
        tokenOwner: target ? { uid: target.ownerUid, role: target.role, branchIds: target.branchIds } : null,
        requestedPurpose: purpose,
      });
      if (!decision.allowed || !decision.ownerUid) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      if (decision.auditRequired && req.user?.uid) {
        await auditAdminDispatch({
          actorUid: req.user.uid,
          purpose: decision.purpose,
          recipientUid: decision.ownerUid,
          token: token as string,
        });
      }

      const report = await dispatchFCMWithReport({
        token,
        title,
        body,
        data,
        purpose: decision.purpose,
        recipientUid: decision.ownerUid,
        actor: { uid: req.user?.uid, role, trusted: true },
      });
      // `success` is DELIVERY truth. When the transport reached nobody but the
      // customer inbox row was written, the caller sees `inboxPersisted: true`
      // instead of a false "success" it could not support.
      res.status(200).json({ success: report.delivered, inboxPersisted: report.inboxPersisted });
    } catch (err: any) {
      respondInternalError(res, err, {
        scope: "notifications/dispatch",
        message: "Failed to dispatch notification",
        code: "NOTIFICATION_DISPATCH_FAILED",
      });
    }
  }
);

// Device token registration: the single server-owned entry point for push
// identity. Clients previously wrote users/{uid}.fcmTokens + device_tokens
// directly (no validation, no platform/version metadata, no ownership proof
// beyond rules). This endpoint validates, stamps metadata, and links both.
app.post("/notifications/registerToken", requireAuth, validateBody(registerTokenSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const { token, platform, appVersion, installationId } = req.body as {
      token?: string;
      platform?: string;
      appVersion?: string;
      installationId?: string;
    };
    if (
      !token ||
      typeof token !== "string" ||
      token.length < 10 ||
      token.length > 500 ||
      !isValidFirebaseTokenDocId(token)
    ) {
      res.status(400).json({ error: "valid token is required" });
      return;
    }
    if (platform !== undefined && !["ios", "android", "web"].includes(platform)) {
      res.status(400).json({ error: "platform must be ios, android, or web" });
      return;
    }
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    // Ownership gate (standing claim): the handler BELOW used to merge
    // userId: uid unconditionally — a foreign caller silently rebound a token
    // owned by another account, concurrent registers raced (last write
    // wins), and ownerless legacy docs were claimable by anyone. The seam
    // makes claim/refresh/refuse one transaction: authenticated uid only,
    // foreign/ownerless binding refuses race-safe, and the exact wire
    // contract (200 {success}, generic 409) is pinned by httpResponseFor's
    // unit tests.
    const result = await registerDeviceToken({
      token,
      uid,
      platform,
      appVersion,
      installationId,
      role: typeof (req.user as any)?.role === "string" ? (req.user as any).role : null,
    });
    const http = httpResponseFor(result);
    res.status(http.status).json(http.body);
  } catch (err: any) {
    if (err?.statusCode === 400) {
      console.error("[registerToken] invalid registration request:", err?.message || err);
      res.status(400).json(tokenRouteValidationBody(err));
      return;
    }
    // Fixed body: transaction retry-exhaustion / infra text must not leak to
    // the client; the detail is logged instead.
    console.error("[registerToken] registration failed:", err?.message || err);
    res.status(500).json({ error: "Failed to register token" });
  }
});

// Device detach on logout (Loop 37/120): deletes the token identity and
// scrubs every fan-out list via Admin SDK. RequireAuth (call pre-signout).
// Unknown tokens succeed — logout must never fail on already-clean state.
app.post("/notifications/unregisterToken", requireAuth, validateBody(unregisterTokenSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const { token } = req.body as { token?: string };
    if (
      !token ||
      typeof token !== "string" ||
      token.length < 10 ||
      token.length > 500 ||
      !isValidFirebaseTokenDocId(token)
    ) {
      res.status(400).json({ error: "valid token is required" });
      return;
    }
    const result = await unregisterDeviceToken({ token, uid: req.user?.uid });
    res.status(200).json(result);
  } catch (err: any) {
    // Typed validation refusals are caller errors (400 with their code); every
    // other failure stays the fixed opaque 500 body (transaction text/path/
    // Firestore verdict must not leak; detail is logged by respondInternalError).
    if (err?.statusCode === 400) {
      res.status(400).json(tokenRouteValidationBody(err));
      return;
    }
    respondInternalError(res, err, {
      scope: "notifications/unregisterToken",
      message: "Failed to unregister token",
      code: "TOKEN_UNREGISTER_FAILED",
    });
  }
});

// Canonical per-installation notification preferences (contract §7, §8).
// The server is the only writer of users/{uid}/device_prefs/{installationId};
// the body can never carry a uid, category enum, or security field (strict
// schema), and every write is CAS-guarded by expectedVersion.
//
// GET is the canonical read the customer hydration barrier depends on. An
// absent record is a normal 200 with documented defaults at version 0 — never
// a 404 (404 means route/build mismatch and must stay terminal on the client).
app.get("/notifications/preferences", requireAuth, async (req: AuthenticatedRequest, res) => {
  try {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const parsed = notificationInstallationIdSchema.safeParse(req.query?.installationId);
    if (!parsed.success) {
      res.status(400).json({ error: "valid installationId is required" });
      return;
    }
    const result = await getDevicePreferences({ uid, installationId: parsed.data });
    res.status(200).json(result);
  } catch {
    res.status(500).json({ error: "Failed to read notification preferences" });
  }
});

app.post("/notifications/preferences", requireAuth, validateBody(updateNotificationPreferencesSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const { installationId, notificationPrefs, expectedVersion, mutationId } = req.body as {
      installationId: string;
      notificationPrefs: Record<string, boolean>;
      expectedVersion: number;
      mutationId?: string;
    };
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    const result = await updateDevicePreferences({
      uid,
      installationId,
      notificationPrefs,
      expectedVersion,
      mutationId,
    });
    res.status(200).json(result);
  } catch (err: any) {
    if (
      err instanceof DevicePrefsVersionConflict ||
      err?.code === "PREF_VERSION_CONFLICT" ||
      err?.code === "idempotency_conflict"
    ) {
      const code =
        err?.code === "idempotency_conflict" ? "idempotency_conflict" : "PREF_VERSION_CONFLICT";
      // The customer conflict card rebases on these values; omitting them makes
      // "Keep mine" send expectedVersion 0 against an existing doc forever.
      res.status(409).json({
        error:
          code === "idempotency_conflict"
            ? "idempotency conflict"
            : "preferences version conflict",
        code,
        currentVersion: typeof err?.currentVersion === "number" ? err.currentVersion : 0,
        currentPrefs: err?.currentPrefs ?? null,
      });
      return;
    }
    res.status(500).json({ error: "Failed to update notification preferences" });
  }
});

// Device → topic subscription (FCM topics can only be subscribed
// server-side; clients call this after push registration and branch switch).
// Escalation fan-out topics (regional_managers, superadmins, tickets_escalated)
// were published but UNSUBSCRIBABLE — every push went nowhere. They are now
// subscribable with role checks; branch topics stay ownership-checked via token.
app.post("/notifications/subscribe", requireAuthWithStaffRegistryScope, validateBody(topicSubscriptionSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const { token, topics } = req.body as { token?: string; topics?: string[] };
    if (!token || !Array.isArray(topics) || topics.length === 0) {
      res.status(400).json({ error: "token and non-empty topics[] are required" });
      return;
    }
    if (!isValidFirebaseTokenDocId(token)) {
      res.status(400).json({ error: "valid token is required", code: "INVALID_TOKEN" });
      return;
    }
    // The registry gate above already replaced req.user's role/branchIds/
    // isBrandAdmin for staff, so this is a PURE shape normalization of the
    // post-gate caller — no second, claim-authoritative registry lookup here.
    const caller = topicCallerFromClaims(req.user);
    // Loop 4/120: branch operational topics are staff-only (customers could
    // attach any branch's KOT/ticket pushes to their own token). SEC-01: staff
    // are also limited to their assigned branchIds (legacy claim shapes and
    // the users/admins docs are resolved in the route layer).
    const clean = filterSubscribableTopics(topics, caller);
    if (clean.length === 0) {
      res.status(400).json({ error: "no subscribable branch topics" });
      return;
    }
    const { db, messaging } = await import("./core/firebase");
    const tokenDoc = await db.collection("device_tokens").doc(token).get();
    const ownerId = tokenDoc.exists ? (tokenDoc.data() as any)?.userId : undefined;
    // Fail CLOSED: a missing doc, an ownerless legacy row, or a foreign owner
    // all refuse. The previous `if (ownerId && ownerId !== uid)` admitted the
    // first two, so any caller could attach their own token to topics (or
    // probe/re-use a token whose ownership was never proven).
    if (typeof ownerId !== "string" || ownerId !== req.user?.uid) {
      res.status(403).json({ error: "token belongs to a different user" });
      return;
    }
    // allSettled, not all: one rejected topic call used to 500 the whole route
    // and skip the ledger write for the topics that DID subscribe. Report the
    // per-topic truth instead (`subscribed` = landed only).
    const settled = await Promise.allSettled(
      clean.map((topic) => messaging.subscribeToTopic(token, topic))
    );
    const subscribed = clean.filter((_, index) => {
      const result: any = settled[index];
      return result?.status === "fulfilled" && !(result.value?.failureCount > 0);
    });
    const failures = clean.length - subscribed.length;
    if (subscribed.length > 0) {
      // Track the credential's topic membership server-side: FCM exposes no
      // reverse lookup, so an account deletion/demotion can release only what
      // it can enumerate. A missing write is non-fatal (the push still works),
      // so this can never turn a successful subscribe into a 500.
      try {
        await db.collection("device_tokens").doc(token).set(
          {
            topics: FieldValue.arrayUnion(...subscribed),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      } catch (err: any) {
        // The subscription itself landed, so a 500 would be wrong - but a
        // SILENT loss leaves the topic un-releasable on demotion. Surface it.
        console.warn(
          `[Notifications] topic ledger write failed for a token (${String(token).slice(0, 12)}...):`,
          err?.message || err
        );
      }
    }
    res.status(200).json({ success: failures === 0, subscribed, failures });
  } catch (err: any) {
    respondInternalError(res, err, {
      scope: "notifications/subscribe",
      message: "Failed to subscribe topics",
      code: "TOPIC_SUBSCRIBE_FAILED",
    });
  }
});

// Release stale branch topics on account/branch switch or sign-out —
// otherwise the previous outlet keeps paging this terminal. Same shape,
// same guards as subscribe.
app.post("/notifications/unsubscribe", requireAuthWithStaffRegistryScope, validateBody(topicSubscriptionSchema), async (req: AuthenticatedRequest, res) => {
  try {
    const { token, topics } = req.body as { token?: string; topics?: string[] };
    if (!token || !Array.isArray(topics) || topics.length === 0) {
      res.status(400).json({ error: "token and non-empty topics[] are required" });
      return;
    }
    if (!isValidFirebaseTokenDocId(token)) {
      res.status(400).json({ error: "valid token is required", code: "INVALID_TOKEN" });
      return;
    }
    // Same post-gate caller as subscribe: registry scope only, never the
    // stale token's branchIds.
    const caller = topicCallerFromClaims(req.user);
    // Release is authorized by TOKEN OWNERSHIP + staff role, not by the
    // caller's CURRENT branch scope: after a branch switch the topics to drop
    // belong to the previous branch and would fail a scope filter, leaving
    // the old outlet paging this terminal forever. Shape allowlist only.
    const clean = filterReleasableTopics(topics, caller);
    if (clean.length === 0) {
      res.status(400).json({ error: "no unsubscribable topics" });
      return;
    }
    const { db, messaging } = await import("./core/firebase");
    const tokenDoc = await db.collection("device_tokens").doc(token).get();
    const ownerId = tokenDoc.exists ? (tokenDoc.data() as any)?.userId : undefined;
    // Ownership is still mandatory (and fail-closed on an ownerless doc):
    // only the account the token is bound to may release its topics.
    if (typeof ownerId !== "string" || ownerId !== req.user?.uid) {
      res.status(403).json({ error: "token belongs to a different user" });
      return;
    }
    // Same allSettled rule as subscribe: a rejected call is one failed topic,
    // not a 500 that leaves the ledger stale for the topics that did release.
    const settled = await Promise.allSettled(
      clean.map((topic) => messaging.unsubscribeFromTopic(token, topic))
    );
    const unsubscribed = clean.filter((_, index) => {
      const result: any = settled[index];
      return result?.status === "fulfilled" && !(result.value?.failureCount > 0);
    });
    const failures = clean.length - unsubscribed.length;
    if (unsubscribed.length > 0) {
      // Prune the ledger too. Non-fatal: a surviving entry only widens a later
      // cleanup's release set (a superset is safe), while a 500 here would
      // report a successful unsubscribe as failed.
      try {
        await db.collection("device_tokens").doc(token).set(
          {
            topics: FieldValue.arrayRemove(...unsubscribed),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      } catch {
        /* best effort */
      }
    }
    res.status(200).json({ success: failures === 0, unsubscribed, failures });
  } catch (err: any) {
    respondInternalError(res, err, {
      scope: "notifications/unsubscribe",
      message: "Failed to unsubscribe topics",
      code: "TOPIC_UNSUBSCRIBE_FAILED",
    });
  }
});

app.post(
  "/auth/setClaims",
  requireAuth,
  authSetClaimsLimiter,
  requireRole(["brand_owner", "developer"]),
  validateBody(setClaimsSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      // Loop 7: pass the caller — without it the in-function
      // assertCallerCanAssignRole always throws (legit brand calls 500).
      const result = await setUserCustomClaims(req.body, req.user as any);
      res.status(200).json(result);
    } catch (err: any) {
      // A refused regional scope (branches named for cities with no branches)
      // or an unverifiable branch lookup is a service-authored status, not a
      // crash: answer the caller's typed 4xx/503 and keep the literal message
      // so the brand can fix/retry the request. Everything untyped stays the
      // opaque 500 surface.
      const status = preserveTypedServiceStatus(err, 500);
      respondRouteError(res, err, status, {
        scope: "auth/setClaims",
        message: "Failed to set custom claims",
        code: "SET_CLAIMS_FAILED",
        opaqueWhenUntyped: true,
      });
    }
  }
);

app.post(
  "/auth/assignRole",
  requireAuth,
  authAssignRoleLimiter,
  // SEC-08: defence in depth. The service still asserts the caller's role
  // (assertCallerCanAssignRole) — this layer means a refactor of that check
  // cannot turn the route into an open privilege-escalation endpoint.
  requireRole(["brand_owner", "developer"]),
  validateBody(assignRoleSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await assignUserRole(req.user, req.body);
      res.status(200).json(result);
    } catch (err: any) {
      // Typed service refusals keep their OWN status — notably the retryable
      // 503s (EXISTING_SCOPE_UNAVAILABLE / REGIONAL_BRANCH_SCOPE_UNAVAILABLE,
      // thrown when a scope read fails and NO claims were minted). Collapsing
      // those to 400 told the brand console the request was malformed and must
      // not be retried, when the correct action is "retry shortly". Mirrors
      // /auth/setClaims above; untyped crashes still answer opaque 500.
      const status =
        err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 409 || err.statusCode === 503
          ? err.statusCode
          : err.message?.includes("Permission denied")
            ? 403
            : 400;
      respondRouteError(res, err, status, {
        scope: "auth/assignRole",
        message: "Failed to assign user role",
        code: "ASSIGN_ROLE_FAILED",
        extra: { ...(typeof err?.code === "string" && err.code ? { code: err.code } : {}) },
        opaqueWhenUntyped: true,
      });
    }
  }
);

app.post(
  "/auth/revokeRole",
  requireAuth,
  // SEC-08: same defence-in-depth layer as assignRole.
  requireRole(["brand_owner", "developer"]),
  validateBody(revokeRoleSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const targetUid = req.body.targetUid || req.body.uid;
      const result = await revokeUserRole(req.user, targetUid);
      res.status(200).json(result);
    } catch (err: any) {
      // Same typed-status honouring as /auth/assignRole: a deliberate 503/400
      // from the claims service must not be re-labelled by message sniffing.
      const status =
        err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 409 || err.statusCode === 503
          ? err.statusCode
          : err.message?.includes("Permission denied")
            ? 403
            : 400;
      respondRouteError(res, err, status, {
        scope: "auth/revokeRole",
        message: "Failed to revoke user role",
        code: "REVOKE_ROLE_FAILED",
        extra: { ...(typeof err?.code === "string" && err.code ? { code: err.code } : {}) },
        opaqueWhenUntyped: true,
      });
    }
  }
);

// F06: the authoritative, audited staff suspension control.
// Brand-only, exactly like /auth/assignRole and /auth/revokeRole; the service
// re-asserts the caller AND its activation inside the write transaction.
app.post(
  "/auth/suspendStaff",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  validateBody(staffSuspensionSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const result = await setStaffActive(req.body, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      // Typed refusals keep their status + code; anything else stays a
      // fail-closed 500 without leaking internals.
      const typed =
        typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500;
      respondRouteError(res, err, typed ? err.statusCode : 500, {
        scope: "auth/suspendStaff",
        message: "Failed to change staff access",
        code: "STAFF_SUSPEND_FAILED",
        extra: { ...(typeof err?.code === "string" ? { code: err.code } : {}) },
      });
    }
  }
);

// Ops/audit: the ONLY writer of `admin_audit_logs.legalHold`, the flag the
// archive worker honours. Brand-only (branch roles can never reach it); the
// service re-checks the caller and writes the hold + audit row atomically.
// Not App Check-enrolled yet: no shipped client calls it, and enrolling ahead
// of the client would 403 the first integration when enforcement is on.
app.post(
  "/ops/auditLegalHold",
  requireAuth,
  requireRole(["brand_owner", "developer"]),
  validateBody(auditLegalHoldSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const { setAuditLegalHold } = await loadAuditLegalHold();
      const result = await setAuditLegalHold(req.body, req.user);
      res.status(200).json(result);
    } catch (err: any) {
      const typed =
        typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 500;
      respondRouteError(res, err, typed ? err.statusCode : 500, {
        scope: "ops/auditLegalHold",
        message: "Failed to change audit legal hold",
        code: "AUDIT_LEGAL_HOLD_FAILED",
        extra: { ...(typeof err?.code === "string" ? { code: err.code } : {}) },
      });
    }
  }
);

app.post(
  "/auth/migrateGuest",
  requireAuth,
  validateBody(migrateGuestSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      const permanentUid = req.user?.uid || req.body.permanentUid;
      if (!permanentUid) {
        res.status(400).json({ error: "Missing authenticated customer UID" });
        return;
      }
      // F3 (W21-R5): users/{uid}.email is a KNOWN identity email for account
      // erasure (audit actorEmail matching), so a caller-asserted body email
      // must never be persisted. Only the ID-token email may be written, and
      // only when it is verified and the body does not contradict it; a
      // mismatched or unverified email is dropped (safe default).
      const tokenEmail =
        typeof (req.user as any)?.email === "string" ? (req.user as any).email.trim() : "";
      const bodyEmail = typeof req.body.email === "string" ? req.body.email.trim() : "";
      const verifiedTokenEmail =
        tokenEmail && (req.user as any)?.email_verified !== false ? tokenEmail : "";
      const profileEmail =
        verifiedTokenEmail &&
        (!bodyEmail || bodyEmail.toLowerCase() === verifiedTokenEmail.toLowerCase())
          ? verifiedTokenEmail
          : undefined;
      const result = await migrateGuestAccount(
        {
          ...req.body,
          permanentUid,
          phone: req.body.phone || (req.user as any)?.phone_number,
          email: profileEmail,
        },
        // M4: the second argument is the ID-token-verified caller. Without it
        // the service's caller/target bind and the OTP-verified-phone
        // contradiction guard are dead code, so a body phone could overwrite
        // the profile and a client-supplied target would go unchecked.
        req.user
      );
      res.status(200).json(result);
    } catch (err: any) {
      // Deliberate refusals (target mismatch, contradictory body phone,
      // missing/invalid guest proof) are typed 4xx/503. Pass them through so the
      // client can act (re-auth / pick the right account / retry) instead of
      // retrying a 500; anything else stays a fail-closed 500.
      const typed = preserveTypedServiceStatus(err, 500);
      respondRouteError(res, err, typed, {
        scope: "auth/migrateGuest",
        message: "Failed to migrate guest session",
        code: "MIGRATE_GUEST_FAILED",
        extra: { ...(typeof err?.code === "string" && err.code ? { code: err.code } : {}) },
      });
    }
  }
);

app.post(
  "/auth/verifyBonusEligibility",
  requireAuth,
  validateBody(verifyBonusSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      // LOW (audit): the body phone used to be honoured, so any authenticated
      // caller could probe whether an ARBITRARY registered number had claimed
      // the bonus (the `reason` string was the oracle). Only the caller's own
      // verified token identity may be checked, and the answer is a bare
      // boolean — no per-reason explanation of whose number matched what.
      const phone = (req.user as any)?.phone_number;
      const uid = req.user?.uid;
      const result = await verifyBonusEligibility(phone, uid);
      res.status(200).json({ eligible: result.eligible === true });
    } catch (err: any) {
      respondInternalError(res, err, {
        scope: "auth/verifyBonusEligibility",
        message: "Failed to verify bonus eligibility",
        code: "BONUS_ELIGIBILITY_FAILED",
      });
    }
  }
);

// Account erasure (Loop 50/120 — DPDP right): deletes the caller's own Auth
// user ONLY (uid from verified token, never the body) after explicit
// confirmation. The deletion trigger scrubs carts/admins/PII.
app.post(
  "/auth/deleteAccount",
  requireAuth,
  validateBody(deleteAccountSchema),
  async (req: AuthenticatedRequest, res) => {
    try {
      if (req.body?.confirm !== true) {
        res.status(400).json({ error: "Account deletion requires explicit confirmation." });
        return;
      }
      const uid = req.user?.uid;
      if (!uid) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      // LOW (audit): a stolen live token must not be able to erase the account.
      // `auth_time` proves a RECENT sign-in; the 401 is re-authentication.
      const result = await deleteUserAccount(uid, (req.user as any)?.auth_time);
      res.status(200).json(result);
    } catch (err: any) {
      const status = err?.statusCode === 401 ? 401 : 500;
      respondRouteError(res, err, status, {
        scope: "auth/deleteAccount",
        message: "Failed to delete account",
        code: "DELETE_ACCOUNT_FAILED",
        extra: { ...(status === 401 && err?.code ? { code: err.code } : {}) },
      });
    }
  }
);

// Partner-facing read of the server-only `order_ratings` collection. GET only;
// the module carries the whole handler, so the shared route list changes by one
// line. Scope is enforced inside the service by the same `assertBranchAccess`
// rule the store-status and settlement routes use.
registerRatingsReadRoute(app);

// DPDP consent evidence: server-owned, append-only, uid from the verified token.
registerConsentRoutes(app);

// Customer-facing franchise-lead intake (franchiseLeadSchema, server-owned
// status/requestId/timestamps, customerId bound to verified token uid).
registerFranchiseLeadRoutes(app);

// Customer phone-change routes (P-69): request fails closed (503) while no
// server-side SMS OTP provider is configured; confirm syncs only when a fresh
// ID token AND Firebase Auth record agree on the verified new phone number.
registerPhoneChangeRoutes(app, authPhoneChangeLimiter);

// P-74: write-once, server-owned date of birth (client writes denied by Firestore rules).
app.post(
  "/auth/dateOfBirth",
  requireAuth,
  authDateOfBirthLimiter,
  validateBody(setDateOfBirthSchema),
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user?.uid;
    if (!uid) {
      res.status(401).json({ error: "Unauthorized", code: "UNAUTHORIZED" });
      return;
    }
    try {
      const result = await setDateOfBirthForUser(uid, req.body.dateOfBirth);
      res.status(200).json(result);
    } catch (err: unknown) {
      const status = err instanceof DateOfBirthError ? err.statusCode : 500;
      const code =
        err instanceof DateOfBirthError ? err.code : "DATE_OF_BIRTH_SET_FAILED";
      respondRouteError(res, err, status, {
        scope: "auth/dateOfBirth",
        message: "We couldn't save your date of birth right now. Please try again.",
        code,
        extra: { code },
        opaqueWhenUntyped: true,
      });
    }
  }
);

// Unauthenticated, redacted browser-error beacon (log-only, 2 KiB cap, IP-limited).
registerErrorReportRoute(app);

registerResolveStoreWriteRoute(app);

// Phase 1 (private outlet ids): additive replacement read channels. The apps
// are untouched in this phase; these endpoints are ready for phase 2.
registerOutletLinkRoutes(app);

/**
 * S5 — the API answers JSON for EVERY outcome, including "no such route" and an
 * unhandled throw.
 *
 * Express's defaults are an HTML page for an unknown path (an app client gets
 * markup where it expects a body it can parse) and, under
 * NODE_ENV=development, a full stack trace for a thrown error. Neither belongs
 * on a public surface, and the second is a disclosure of file paths, library
 * versions and internal call structure.
 */
export const apiNotFoundHandler = (_req: Request, res: Response): void => {
  res.status(404).json({ error: "Not found", code: "NOT_FOUND" });
};
app.use(apiNotFoundHandler);

/**
 * Terminal error middleware. It MUST keep four parameters: that arity is how
 * Express recognises an error handler (three would make it another normal
 * middleware and the error would fall through to Express's HTML page).
 *
 * The body is constant in every environment — development included, because a
 * stack is not part of a wire contract and "it only leaks in dev" stops being
 * true the first time a staging deploy is reachable. The real error is logged.
 */
export const apiErrorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction
): void => {
  if (res.headersSent) {
    // The response already started; the only correct move is to let Express
    // destroy the connection rather than append half a second body to it.
    next(err);
    return;
  }
  console.error("[api] unhandled request error:", err);
  // A middleware-level refusal (CORS origin rejection) is a 403, not a server
  // crash. Only the status is honoured; the body stays opaque so no internal
  // error text can leak.
  const status = Number(
    (err as { statusCode?: unknown; status?: unknown })?.statusCode ??
      (err as { status?: unknown })?.status
  );
  if (status === 403) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  res.status(500).json({ error: "Internal server error" });
};
app.use(apiErrorHandler);

// Primary HTTP Entrypoint with Cloud Functions v2 resource bounds
export const api = onRequest(
  {
    region: REGION,
    cors: false,
    memory: "512MiB",
    maxInstances: 20,
    timeoutSeconds: 60,
    concurrency: 80,
    invoker: "public",
  },
  app
);

// ==========================================
// 6. CLOUD SCHEDULERS
// ==========================================

export const hourlyPetpoojaMenuSync = onSchedule(
  {
    region: REGION,
    schedule: "0 * * * *", // Hourly
    timeZone: "Asia/Kolkata",
    // A8-9: active branches are synced in chunks of 4 with a 15s menu GET each,
    // so >16 active branches can exceed the 60s v2 default and be killed mid-walk
    // (later branches stay stale that hour; the 30-minute lock TTL means no later
    // tick recovers the same run). Same posture as the other fan-out schedulers.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    // Whole-run overlap guard (TTL < cadence, >> 60s function timeout):
    // a still-running tick makes the next one skip instead of double-scan.
    const { ran, result } = await withSchedulerLock(
      "hourly-petpooja-menu-sync",
      30 * 60 * 1000,
      () => syncAllBranchesPetpoojaMenu()
    );
    if (!ran) {
      console.log("[Hourly Sync] previous tick still running — skipped");
      return;
    }
    console.log(`[Hourly Sync] Processed ${result!.syncedBranches} branches`);
  }
);

export const retryPetpoojaOrders = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // Stress sweep 2026-10-24 (M2): the 100-doc window × 15s abort budget can
    // overrun the 60s v2 default and die mid-claim. 9 minutes bounds it
    // comfortably (worst case ~375s) so a claimed batch always finishes.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "retry-petpooja-orders",
      // Must outlive the 540s function timeout; a shorter TTL lets the next
      // tick take over while this run is still legal.
      12 * 60 * 1000,
      () => retryPendingPetpoojaOrdersWorker()
    );
    if (!ran) {
      console.log("[Retry Worker] previous tick still running — skipped");
      return;
    }
    console.log(`[Retry Worker] Retried ${result!.retriedCount} KOT orders`);
  }
);

export const alertPendingPetpoojaOrders = onSchedule(
  {
    region: REGION,
    schedule: "*/1 * * * *", // Every minute: 2-min alert / 5-min escalation
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 60,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "alert-pending-petpooja-orders",
      // Must outlive the 60s function timeout; a shorter TTL lets the next
      // tick take over while this run is still legal.
      2 * 60 * 1000,
      () => posPendingAlertsWorker()
    );
    if (!ran) {
      console.log("[POS Pending Alerts] previous tick still running — skipped");
      return;
    }
    console.log(
      `[POS Pending Alerts] 2m=${result!.alerts2m} 5m=${result!.escalations5m}`
    );
  }
);

export const retryPetpoojaOrderCancels = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // Same reasoning as the KOT retry worker: up to 100 claimed rows, each with
    // a 15s abort budget, would overrun the 60s v2 default and die mid-claim.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "retry-petpooja-order-cancels",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      () => retryPendingPetpoojaOrderCancelsWorker()
    );
    if (!ran) {
      console.log("[POS Cancel Worker] previous tick still running — skipped");
      return;
    }
    console.log(
      `[POS Cancel Worker] cancelled=${result!.cancelledCount} manual=${result!.manualRequiredCount} failed=${result!.failedCount} deferred=${result!.deferredCount}`
    );
  }
);

export const restoreSoldOutItems = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // A batch of 40 restores, 4 at a time, each possibly holding a POS POST.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "restore-sold-out-items",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      () => restoreDueSoldOutItems()
    );
    if (!ran) {
      console.log("[SoldOutTimer] previous tick still running — skipped");
      return;
    }
    console.log(
      `[SoldOutTimer] restored=${result!.restoredCount} skipped=${result!.skippedCount} posSynced=${result!.posSynced} posFailed=${result!.posFailed}`
    );
  }
);

export const ticketInactivityReminder = onSchedule(
  {
    region: REGION,
    schedule: "*/15 * * * *", // Every 15 minutes
    timeZone: "Asia/Kolkata",
    // Up to 100 candidate tickets, each with a transaction, and every FCM
    // alert is flushed only AFTER the scan loop. On the 60s default a backlog
    // could be killed before the flush, so alerts were repeatedly deferred
    // (markers survived, but customers waited). 540s matches the other
    // fan-out workers and stays below the 10-minute lock TTL.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "ticket-inactivity-reminder",
      10 * 60 * 1000,
      () => checkTicketInactivityReminders()
    );
    if (!ran) {
      console.log("[Ticket Inactivity Worker] previous tick still running — skipped");
      return;
    }
    console.log(`[Ticket Inactivity Worker] Sent ${result!.remindedCount} reminders`);
  }
);

export const pollActivePorterDeliveries = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // A8-5: up to 25 stale orders per tick in chunks of 5, each a provider GET
    // bounded at 15s (~75s worst case) — never the 60s v2 default, which would
    // kill the tick mid-batch and leave later chunks' `porterPollCount` frozen.
    // Matches its Shadowfax sibling's posture.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    if (!config.porter.enabled) {
      console.log("[Porter Polling Worker] Porter retired (PORTER_ENABLED=false) — skipped");
      return;
    }
    const { pollActivePorterOrdersWorker } = await loadPorter();
    const { ran, result } = await withSchedulerLock(
      "poll-active-porter",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      () => pollActivePorterOrdersWorker()
    );
    if (!ran) {
      console.log("[Porter Polling Worker] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Porter Polling Worker] Polled ${result!.polledCount} orders, updated ${result!.updatedCount} orders`
    );
  }
);

// Shadowfax status-poll reconciliation. Shadowfax retries a callback at
// 5-minute intervals for only 7 attempts (35 minutes) and its own docs say to
// use "Get Order Details as a reconciliation fallback" — so a missed callback is
// otherwise permanent: the order sits on the Shadowfax binding with a frozen
// customer tracker. Shadowfax orders only; advancing states only; never books,
// rebooks or cancels (a pull-observed cancellation is parked for a human).
// The same tick finishes a rider cancellation owed by a cancelled order
// (P1-E): intent is durable on the order, retried here, dead-lettered loudly.
export const pollActiveShadowfaxDeliveries = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // Up to 25 stale orders per tick, each a provider GET + a transaction:
    // never the 60s v2 default (matches its Porter sibling's posture).
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const runShadowfaxTick = async () => {
      const poll = await pollActiveShadowfaxOrdersWorker();
      // Dispatch-ready and P1-E cancel retries run INSIDE the same scheduler
      // lease (not after release): an overlapping tick must never resend a
      // ready signal or rider cancel this tick is still working on. The
      // per-order transactional leases in shadowfax.reconcile additionally
      // serialize these against the inline KDS ready / kitchen cancel calls.
      const ready = await retryPendingShadowfaxReadySignals();
      const cancels = await retryPendingShadowfaxCancels();
      return { poll, ready, cancels };
    };
    const { ran, result } = await withSchedulerLock(
      "poll-active-shadowfax",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      runShadowfaxTick
    );
    if (!ran) {
      console.log("[Shadowfax Poll Worker] previous tick still running — skipped");
      return;
    }
    const { poll, ready, cancels } = result!;
    console.log(
      `[Shadowfax Poll Worker] Polled ${poll.polledCount} orders, updated ${poll.updatedCount}, parked ${poll.parkedCount}`
    );
    if (ready.scanned > 0) {
      console.log(
        `[Shadowfax Ready Worker] Resent ${ready.retriedCount} of ${ready.scanned} pending dispatch-ready signals, ${ready.failedCount} failed`
      );
    }
    if (cancels.scanned > 0) {
      console.log(
        `[Shadowfax Cancel Worker] Retried ${cancels.retriedCount} of ${cancels.scanned} pending rider cancellations, ${cancels.deadLetteredCount} dead-lettered`
      );
    }
  }
);

// Borzo status-poll reconciliation. Borzo retries webhooks at increasing
// intervals for up to 24h; GET /api/business/1.8/orders is the documented
// fallback so missed/unconfigured callbacks do not leave bookings stuck.
// Lazy-imported so `borzo.adapter` and `dispatch.webhooks` stay off the
// cold-start graph of unrelated HTTP handlers.
export const pollActiveBorzoDeliveries = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // Up to 25 stale orders per tick, each a provider GET + a transaction:
    // match Shadowfax/Porter pollers instead of the 60s v2 default.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    if (!config.borzo.enabled) {
      console.log("[Borzo Poll Worker] Borzo disabled (BORZO_ENABLED=false) — skipped");
      return;
    }
    const { pollActiveBorzoOrdersWorker } = await import(
      "./modules/dispatch/borzo.reconcile"
    );
    const { ran, result } = await withSchedulerLock(
      "poll-active-borzo",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      () => pollActiveBorzoOrdersWorker()
    );
    if (!ran) {
      console.log("[Borzo Poll Worker] previous tick still running — skipped");
      return;
    }
    if (result?.skipped) {
      console.log(`[Borzo Poll Worker] skipped (${result.skipReason})`);
      return;
    }
    console.log(
      `[Borzo Poll Worker] Polled ${result!.polledCount} orders, updated ${result!.updatedCount}, parked ${result!.parkedCount}`
    );
  }
);

// Auto-rebook worker (mission §3): sweeps orders a CARRIER cancelled (or a
// dispatch that failed) and re-dispatches with the NEXT alternative provider —
// never the one that cancelled, never a staff cancel, never past
// AUTO_REBOOK_MAX_ATTEMPTS. Dead code until this wiring: without a schedule a
// `carrier_cancelled` order sat waiting for a manual rebook forever.
export const autoRebookCancelledDispatches = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // Stress sweep 2026-10-24 (F11): up to AUTO_REBOOK_QUERY_LIMIT orders, each
    // with a fresh quote fan-out + book call (60–90s+ worst case) overruns the
    // 60s v2 default and would die mid-walk. Matches its sibling workers.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { autoRebookDispatchWorker } = await loadDispatch();
    const { ran, result } = await withSchedulerLock(
      "auto-rebook-dispatch",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      () => autoRebookDispatchWorker()
    );
    if (!ran) {
      console.log("[Auto Rebook Worker] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Auto Rebook Worker] scanned ${result!.scanned} — rebooked ${result!.rebooked}, failed ${result!.failed}, busy ${result!.busy}, manual ${result!.manual}, skipped ${result!.skipped}, exhausted ${result!.exhausted}`
    );
  }
);

// A carrier booking with no accepted rider after 8 minutes must surface a
// staff option to cancel and rebook (Porter or best available). This sweep only
// marks the order; it never cancels or books, so a rider who accepts late is
// not double-booked.
export const markDispatchAcceptOverdueJob = onSchedule(
  {
    region: REGION,
    schedule: "* * * * *",
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 60,
  },
  async () => {
    assertScheduledRuntime();
    const { markAcceptOverdueDispatches } = await loadDispatch();
    const { ran, result } = await withSchedulerLock(
      "dispatch-accept-overdue",
      5 * 60 * 1000,
      () => markAcceptOverdueDispatches()
    );
    if (!ran) return;
    if (result && result.marked > 0) {
      console.log(
        `[Dispatch Accept Timeout] scanned ${result.scanned} — marked ${result.marked} overdue`
      );
    }
  }
);

// Stale-claim sweep (F10 crash lane): an order whose dispatch process died
// between the provider's create-order POST and our success write keeps only a
// `dispatch_pending` lease. Once that lease expires, a retry would book a
// SECOND rider. This sweep parks such orders `needs_reconciliation` (never
// rebooks) so staff reconcile the possible remote booking.
export const sweepStaleDispatchClaimsJob = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // 25 per tick, each with a transaction re-read + park write: minutes, not
    // seconds, on a hot collection — never the 60s v2 default.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { sweepStaleDispatchClaims } = await loadDispatch();
    const { ran, result } = await withSchedulerLock(
      "sweep-stale-dispatch-claims",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      () => sweepStaleDispatchClaims()
    );
    if (!ran) {
      console.log("[Stale Claim Sweep] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Stale Claim Sweep] scanned ${result!.scanned} — parked ${result!.parked}`
    );
  }
);

// Franchise settlement statement job (owner decision 2026-11-20): every day at
// 00:20 IST (the first pass on the 1st; later days are idempotent retries),
// settle the PREVIOUS Asia/Kolkata calendar month for every branch. 00:20 (not 00:00) leaves the last orders of the closing month
// time to land and the webhook lane to finish writing captures. The run is
// idempotent — a branch that already has a statement for the month is skipped,
// so a Cloud Scheduler retry can never spawn a spurious version.
export const monthlyBranchSettlements = onSchedule(
  {
    region: REGION,
    // Daily retry for the previous month. The first successful pass writes
    // settlement_runs/{monthKey}.completed, so later days are no-ops; a pass
    // killed past 540s resumes from its last branch checkpoint instead of
    // leaving part of the estate unsettled forever.
    schedule: "20 0 * * *",
    timeZone: "Asia/Kolkata",
    // Every branch × (orders scan + version transaction): minutes, not seconds.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { runMonthlySettlementScheduler } = await loadSettlements();
    const { ran, result } = await withSchedulerLock(
      "monthly-branch-settlements",
      // 60 minutes: a month-end run over many branches must not be taken over by
      // the next tick. The job now runs daily, but a completed month short-circuits
      // before the branch scan, so the long lease only covers an in-flight pass.
      60 * 60 * 1000,
      () => runMonthlySettlementScheduler(),
      // Money-adjacent: a missing lease must skip the tick, never run unguarded.
      "strict-operation"
    );
    if (!ran) {
      console.log("[Settlements] previous run still active — skipped");
      return;
    }
    const summary = result as Awaited<ReturnType<typeof runMonthlySettlementScheduler>>;
    console.log(
      `[Settlements] ${summary.monthKey}: generated ${summary.generated.length}, ` +
        `skipped ${summary.skipped.length}, failed ${summary.failed.length}`
    );
    if (summary.failed.length > 0) {
      // Fail loud: a branch that could not be settled is money the owner cannot
      // reconcile, and the next scheduled attempt is a month away.
      throw new Error(
        `Settlement run ${summary.monthKey} failed for ${summary.failed
          .map((f) => f.branchId)
          .join(",")}`
      );
    }
  }
);

// Automated RazorpayX franchise payouts worker. DISABLED by default: returns
// immediately unless RAZORPAYX_PAYOUT_SCHEDULER_ENABLED="true" AND all
// RazorpayX credentials/source account are configured (fail-closed).
export const monthlyBranchPayouts = onSchedule(
  {
    region: REGION,
    schedule: PAYOUT_SCHEDULER_CRON,
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { runScheduledPayoutsWorker } = await loadPayouts();
    const { ran, result } = await withSchedulerLock(
      "monthly-branch-payouts",
      60 * 60 * 1000,
      () => runScheduledPayoutsWorker(),
      // Money movement: never run without the lease.
      "strict-operation"
    );
    if (!ran) {
      console.log("[Payouts] previous run still active — skipped");
      return;
    }
    if (result?.skipped) {
      console.log(`[Payouts] disabled (${result.reason}) — skipped`);
      return;
    }
    console.log(
      `[Payouts] ${result!.monthKey}: paid ${result!.paid.length}, inFlight ${result!.inFlight.length}, ` +
        `manualRecovery ${result!.manualRecovery.length}, skipped ${result!.skippedStatements.length}, ` +
        `failed ${result!.failed.length}`
    );
    if (result!.failed.length > 0) {
      throw new Error(
        `Payout run ${result!.monthKey} failed for ${result!.failed
          .map((f) => f.statementId)
          .join(",")}`
      );
    }
  }
);

export const cleanupExpiredGuestSessions = onSchedule(
  {
    region: REGION,
    schedule: "0 3 * * *", // Daily at 3:00 AM IST
    timeZone: "Asia/Kolkata",
    // Cart + subcollection cleanup across every expired guest: minutes, not the
    // 60s v2 default (matches the other ops jobs).
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "cleanup-guest-sessions",
      12 * 60 * 60 * 1000,
      () => cleanupExpiredGuestSessionsWorker()
    );
    if (!ran) {
      console.log("[Guest Cleanup Worker] previous run still active — skipped");
      return;
    }
    console.log(`[Guest Cleanup Worker] Purged ${result!.cleanedCartsCount} expired guest carts`);
  }
);

// Physical retention for the server-written replay/snapshot/quote/audit
// collections. `expiresAt` on a quote or rate window only marks it stale; it is
// not a Firestore TTL. This daily worker is the DELETE path. The collection list
// is hardcoded and reviewed in modules/ops/retention.ts — no admin input, no
// generic collection names, and the protected money/identity/audit collections
// are explicitly excluded there. 04:15 IST is off the 03:00 guest-cart and
// month-end settlement windows so their batches cannot overlap.
export const pruneOperationalRetention = onSchedule(
  {
    region: REGION,
    schedule: "15 4 * * *", // Daily at 04:15 AM IST
    timeZone: "Asia/Kolkata",
    // Across 11 policies: up to 2000 deletes in 400-row batches — minutes,
    // not the 60s v2 default.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { pruneOperationalRetentionWorker } = await loadRetention();
    const { ran, result } = await withSchedulerLock(
      "prune-operational-retention",
      12 * 60 * 60 * 1000,
      () => pruneOperationalRetentionWorker()
    );
    if (!ran) {
      console.log("[Retention Prune] previous run still active — skipped");
      return;
    }
    const summary = result as Awaited<ReturnType<typeof pruneOperationalRetentionWorker>>;
    const truncated = summary.policies.filter((policy) => policy.truncated);
    console.log(
      `[Retention Prune] scanned ${summary.scanned}, deleted ${summary.deleted}, ` +
        `failed ${summary.failed}, truncated ${truncated.length}` +
        `${truncated.length > 0 ? ` (${truncated.map((p) => `${p.collection}.${p.field}`).join(",")})` : ""}, ` +
        `opsRecorded ${summary.opsRecorded}`
    );
    if (summary.failed > 0) {
      // Fail loud: a broken policy would otherwise grow its collection forever
      // while the run reports green. Per-policy isolation already ran the rest.
      throw new Error(
        `Retention prune failed for ${summary.policies
          .filter((policy) => policy.failed)
          .map((policy) => `${policy.collection}.${policy.field}(${policy.errorCode ?? "unknown"})`)
          .join(",")}`
      );
    }
  }
);

// Age-based anonymisation (never deletion): support_tickets older than
// 3 years and orders older than 8 years lose personal data via the reviewed
// account-deletion patch builders; money/tax content is kept. Bounded
// batches, already-marked docs skipped, counts recorded in
// `ops_age_retention_runs/{runId}`. Daily at 04:30 IST, after the 04:15
// retention prune. See modules/ops/ageRetention.ts.
export const anonymiseAgedRecords = onSchedule(
  {
    region: REGION,
    schedule: "30 4 * * *", // Daily at 04:30 AM IST
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { anonymiseAgedRecordsWorker } = await loadAgeRetention();
    const { ran, result } = await withSchedulerLock(
      "anonymise-aged-records",
      12 * 60 * 60 * 1000,
      () => anonymiseAgedRecordsWorker()
    );
    if (!ran) {
      console.log("[Age Retention] previous run still active — skipped");
      return;
    }
    const summary = result as Awaited<ReturnType<typeof anonymiseAgedRecordsWorker>>;
    console.log(
      `[Age Retention] scanned ${summary.scanned}, anonymised ${summary.anonymised}, ` +
        `skipped ${summary.skipped}, evidenceFailed ${summary.evidenceFailed}, ` +
        `truncated ${summary.truncated}, failed ${summary.failed}, opsRecorded ${summary.opsRecorded}`
    );
  }
);

// Audit archive + legal hold: copy rows inside the 30-day expiry window to
// `admin_audit_logs_archive` before any TTL can remove them. Expired,
// non-held rows are deleted only after the copy succeeds; a held row keeps
// its hot copy by extending `expiresAt`. Daily at 04:45 IST, after the age
// anonymisation run. See modules/ops/auditArchive.ts.
export const archiveAdminAuditLogs = onSchedule(
  {
    region: REGION,
    schedule: "45 4 * * *", // Daily at 04:45 AM IST
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { archiveAdminAuditLogsWorker } = await loadAuditArchive();
    const { ran, result } = await withSchedulerLock(
      "archive-admin-audit-logs",
      12 * 60 * 60 * 1000,
      () => archiveAdminAuditLogsWorker()
    );
    if (!ran) {
      console.log("[Audit Archive] previous run still active — skipped");
      return;
    }
    const summary = result as Awaited<ReturnType<typeof archiveAdminAuditLogsWorker>>;
    console.log(
      `[Audit Archive] scanned ${summary.scanned}, archived ${summary.archived}, ` +
        `deleted ${summary.deleted}, held-extended ${summary.heldExtended}, ` +
        `failed ${summary.failed}, truncated ${summary.truncated}`
    );
  }
);

// CUS-16: abandon-and-close unpaid online orders. The customer app creates the
// order before Razorpay opens, so closing the sheet leaves a PLACED/pending
// order that nothing else expires (and the KDS would list it). Cancels only
// after the gateway confirms no authorized/captured payment, transactionally,
// so a late capture wins. MUST DEPLOY ONLY AFTER the live payment test that
// pays an existing unpaid order: this job would cancel those fixtures once they
// are 30 minutes old.
export const expireAbandonedUnpaidOrdersJob = onSchedule(  {
    region: REGION,
    schedule: "*/10 * * * *", // Every 10 minutes
    timeZone: "Asia/Kolkata",
    // Up to 100 scanned orders × (intent read + gateway fetch + cancel) — the
    // 60s v2 default would die mid-batch on a busy tick.
    timeoutSeconds: 300,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "expire-abandoned-unpaid-orders",
      9 * 60 * 1000,
      () => expireAbandonedUnpaidOrders()
    );
    if (!ran) {
      console.log("[Unpaid Expiry] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Unpaid Expiry] scanned ${result!.scanned}, candidates ${result!.candidates}, ` +
        `cancelled ${result!.cancelled}, authorized ${result!.skippedAuthorized}, ` +
        `unknown ${result!.skippedUnknown}, failed ${result!.failed}`
    );
  }
);

// Capture-fulfilment recovery: the INDEPENDENT path that finishes a stuck
// capture decision. A capture channel can die holding `checking`, an automatic
// refund can fail transiently (`refund_failed`), or a retryable webhook refusal
// may never be redelivered. Every such order is a paid customer who is neither
// fed nor refunded, so this sweep takes over gates past their lease and either
// finishes the decision, retries the refund with the SAME idempotency key, or
// confirms a capture that is clear to proceed. It never depends on Razorpay
// redelivering anything, and after CAPTURE_GATE_MAX_ATTEMPTS it stops and
// raises a HIGH staff-visible alert instead of retrying forever.
export const recoverStuckCaptureFulfilmentsJob = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *", // Every 5 minutes
    timeZone: "Asia/Kolkata",
    // Up to 50 orders per lane × (gate transaction + possible refund POST):
    // the 60s v2 default would die mid-batch on a busy tick.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "recover-stuck-capture-fulfilments",
      // Must outlive the 540s function timeout.
      12 * 60 * 1000,
      () => recoverStuckCaptureFulfilments()
    );
    if (!ran) {
      console.log("[Capture Recovery] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Capture Recovery] scanned ${result!.scanned}, candidates ${result!.candidates}, ` +
        `refunded ${result!.refunded}, confirmed ${result!.confirmed}, ` +
        `retried ${result!.retried}, escalated ${result!.escalated}, ` +
        `escalationPending ${result!.escalationPending}, failed ${result!.failed}`
    );
  }
);

// M3: drain durable coupon obligations so a captured order never silently
// loses its slot usage, and a slot is never held past a terminal outcome.
export const drainCouponObligationsJob = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *",
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 300,
  },
  async () => {
    assertScheduledRuntime();
    // Timeout (300s) equals the cadence (300s): without the lease a full-budget
    // tick overlaps the next one and both verify the same obligations. TTL is
    // deliberately longer than the function timeout.
    const { ran, result } = await withSchedulerLock(
      "drain-coupon-obligations",
      12 * 60 * 1000,
      () => drainCouponObligationsScheduled()
    );
    if (!ran || !result) {
      console.log("[Coupon Obligations] previous tick still running - skipped");
      return;
    }
    console.log(
      `[Coupon Obligations] committed ${result.committed}, released ${result.released}, ` +
        `left ${result.left}, flagged ${result.flagged}, stranded ${result.stranded}`
    );
  }
);

// ==========================================
// 7. AUTH + FIRESTORE TRIGGERS
// ==========================================

// Revokes staff access and strips PII when an Auth account is deleted.
// onUserDeletedCleanup was dead code until this wiring — no trigger existed.
//
// A cleanup that reports incomplete is THROWN, not logged-and-forgotten: the
// Auth user is already gone, so this is the last chance the platform has to
// retry the event (where the runtime supports it) and it must not look like a
// success. The reconciliation sweep (`resweepIncompleteAccountErasures`) is
// the scheduled backstop for the runs no retry reaches.
export const onAuthUserDeletedCleanup = functionsV1
  .region(REGION)
  .auth.user()
  .onDelete(async (deletedUser) => {
    // F1 (W22-R5): the erasure identity is the AUTH record's, never the
    // client-writable users/{uid} profile. A phone number on an Auth record is
    // phone-auth verified; an email is only trusted when Auth marked it
    // verified (an unverified signup email is attacker-chosen too).
    //
    // Passing the object (even with both fields null) is the authoritative
    // "Auth identity was checked" signal `onUserDeletedCleanup` requires:
    // deleting an account with only an unverified email and no phone must
    // still sanitise users/{uid} instead of deferring forever as if the
    // identity read had failed.
    const ok = await onUserDeletedCleanup(deletedUser.uid, {
      email: deletedUser.emailVerified === true ? deletedUser.email ?? null : null,
      phone: deletedUser.phoneNumber ?? null,
    });
    if (!ok) {
      throw new Error(
        `[Auth Cleanup] User deletion cleanup incomplete for ${deletedUser.uid}; ledger marked incomplete for the reconciliation sweep`
      );
    }
    console.log("[Auth Cleanup] User deletion cleanup done");
  });

export {
  onOrderCreatedNotificationTrigger,
  onOrderStatusChangedNotificationTrigger,
  onTicketCreatedUrgentTrigger,
  onTicketEscalatedNotificationTrigger,
} from "./modules/notifications";

// Crash-lane repair for admission notices: a process that dies between the
// claim and the send leaves a receipt past its lease. The sweep re-claims the
// lease atomically and re-sends exactly once (customer notices are skipped when
// the inbox row already proves the attempt), then stamps the sent marker.
export const sweepStaleAdmissionReceiptsJob = onSchedule(
  {
    region: REGION,
    schedule: "*/5 * * * *",
    timeZone: "Asia/Kolkata",
    timeoutSeconds: 300,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "sweep-stale-admission-receipts",
      // Must outlive the 300s function timeout.
      12 * 60 * 1000,
      () => sweepStaleAdmissionReceipts()
    );
    if (!ran) {
      console.log("[Admission Sweep] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Admission Sweep] scanned ${result!.scanned} — resent ${result!.resent}, recovered ${result!.recovered}, failed ${result!.failed}, parked ${result!.parked}`
    );
  }
);

// SEC-11 (A3 finding 1): the safety net that mirrors POS/payment identifiers
// from `branches/*` into the brand-only `branch_secrets/*` and strips them off
// the branch document. See modules/branches/branchSecrets.ts.
export { onBranchWrittenSecretsMirror } from "./modules/branches";
export { onComboProductCreatedStampRestId } from "./modules/products/comboRestIdTrigger";
// Direct client staff 86s land without the stockVersion bump every server
// writer makes; this trigger fences them so a stale menu merge cannot re-list
// an item whose POS push failed. See modules/products/stockVersionTrigger.
export { onProductStockVersionBump } from "./modules/products/stockVersionTrigger";

// A5/rule C: a Partner brand-directory save FULL-REPLACES `admin_stores/{id}`
// with the public projection, which drops the staff-close override and can
// mirror a stale `isOpen: true` — reopening a kitchen staff closed. The guard
// restores the close from the before snapshot; only the staff route can clear
// it. (Additive export: one new trigger, nothing else on this shared file.)
export { onAdminStoreDirectoryStatusGuard } from "./modules/stores/directoryStatusGuard";

// Phase 1 (private outlet ids): safety net that copies the two outlet ids from
// any store/admin-store write into `admin_stores_private` and `branch_secrets`.
// The server writers do the same atomically; this catches legacy direct writes.
export {
  onStoreOutletIdMirror,
  onAdminStoreOutletIdMirror,
} from "./modules/stores/outletIdMirror";

export const sweepStuckSettlementCapturesJob = onSchedule(
  { region: REGION, schedule: "*/30 * * * *", timeZone: "Asia/Kolkata", timeoutSeconds: 300 },
  async () => {
    assertScheduledRuntime();
    const { runCaptureRecoverySweep } = await loadCaptureRecovery();
    const { ran } = await withSchedulerLock("sweep-stuck-settlement-captures", 20 * 60 * 1000,
      () => runCaptureRecoverySweep());
    if (!ran) console.log("[Capture Recovery] previous tick still running — skipped");
  }
);

// C11 finding 4 (High): resolve orders parked in `awaiting_capture`.
//
// `verifyPayment` refuses an authorized-but-uncaptured payment and stamps that
// state, which `isUnsafeToExpire` then treats as "money may be moving" — so
// before this job those orders could never confirm, never expire and were never
// swept. This ticks every 15 minutes: it re-reads the payment at the gateway,
// releases the marker once the hold is provably gone (so the unpaid-order sweep
// can cancel), keeps the block and pages ops while it is still `authorized`, and
// escalates a hold that the gateway reports as captured. It is additive: no
// other scheduler's lane, lease or cadence is touched.
export const sweepAwaitingCaptureOrdersJob = onSchedule(
  {
    region: REGION,
    schedule: "*/15 * * * *",
    timeZone: "Asia/Kolkata",
    // W26-R6 P3-3: the sweep pages up to 500 parked orders per tick (10 pages ×
    // 50) and paces itself with its own 240s time budget: it stops before this
    // 300s timeout and persists its cursor at the last fully processed order,
    // so a slow gateway read can never kill the tick before the cursor write
    // and repeat the same prefix next tick. The 300s timeout stays as the hard
    // backstop (the 60s margin covers the final writes).
    timeoutSeconds: 300,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "sweep-awaiting-capture-orders",
      10 * 60 * 1000,
      () => sweepAwaitingCaptureOrders()
    );
    if (!ran) {
      console.log("[Awaiting Capture] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Awaiting Capture] scanned ${result!.scanned}, resolved ${result!.resolved}, ` +
        `stillAuthorized ${result!.stillAuthorized}, ` +
        `capturedNeedsReconcile ${result!.capturedNeedsReconcile}, ` +
        `unknown ${result!.unknown}, failed ${result!.failed}`
    );
  }
);

export const retryPendingEvidenceErasures = onSchedule(
  {
    region: REGION,
    schedule: "*/30 * * * *", // Every 30 minutes
    timeZone: "Asia/Kolkata",
    // Up to 50 pending docs × Storage deleteFiles + Firestore update: keep
    // well above the 60s v2 default so a backlog never dies mid-batch.
    timeoutSeconds: 300,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "retry-pending-evidence-erasures",
      20 * 60 * 1000,
      () => retryPendingEvidenceErasuresWorker()
    );
    if (!ran) {
      console.log("[Evidence Erasure Retry] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Evidence Erasure Retry] scanned ${result!.scanned}, erased ${result!.erased}, ` +
        `retried ${result!.retried}, exhausted ${result!.exhausted}, ` +
        `skipped ${result!.skipped}, failed ${result!.failed}`
    );
  }
);

// Erasure reconciliation: an Auth deletion whose cleanup was partial leaves
// `account_pii_anonymisation/{uid}.complete == false`, and the Auth user is
// already gone - nothing else retries the Firestore anonymisation. This sweep
// re-runs the same idempotent cleanup for a bounded batch of incomplete rows,
// alerts on rows that keep failing, purges captured identifiers after their
// retention window, and re-arms config-class evidence latches.
export const resweepIncompleteAccountErasures = onSchedule(
  {
    region: REGION,
    schedule: "*/30 * * * *",
    timeZone: "Asia/Kolkata",
    // 10 rows x the cleanup's 45s anonymisation budget: above the 60s default
    // so a backlog never dies mid-batch.
    timeoutSeconds: 540,
  },
  async () => {
    assertScheduledRuntime();
    const { ran, result } = await withSchedulerLock(
      "resweep-incomplete-account-erasures",
      12 * 60 * 1000,
      () => resweepIncompleteErasuresWorker()
    );
    if (!ran) {
      console.log("[Erasure Sweep] previous tick still running — skipped");
      return;
    }
    console.log(
      `[Erasure Sweep] scanned ${result!.scanned}, completed ${result!.completed}, ` +
        `retried ${result!.retried}, alerted ${result!.alerted}, ` +
        `identifiersPurged ${result!.identifiersPurged}, ` +
        `skipped ${result!.skipped}, failed ${result!.failed}`
    );
  }
);
