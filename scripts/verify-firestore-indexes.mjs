#!/usr/bin/env node
/**
 * Firestore composite-index preflight for the Functions backend.
 *
 * WHY THIS EXISTS
 * ---------------
 * A missing composite index is NOT a degraded read: Firestore answers with gRPC
 * status 9 FAILED_PRECONDITION and the query returns nothing. On 2026-12-04 the
 * POS pending-alert worker had been silently dead for exactly this reason —
 * every `where(petpoojaStatus == X).orderBy(createdAt desc)` scan failed because
 * `firestore.indexes.json` declared only the ASCENDING variant, and the worker
 * caught the failure per status and logged a warning. `firebase deploy` itself
 * does not prove an index is READY either: it prints "indexes deployed" while
 * the build is still running, and queries keep failing with code 9 until the
 * build finishes.
 *
 * So: run the ACTUAL composite-dependent query shapes the backend executes,
 * read-only, against the project being deployed, and refuse a green light when
 * any of them returns code 9.
 *
 * Usage (from the repository root):
 *   node scripts/verify-firestore-indexes.mjs --project <projectId>
 *
 *   --project <id>  REQUIRED. Target project, e.g. burgonomics-7faa8.
 *   --help          Print this help and exit 0.
 *
 * Credentials: Application Default Credentials only.
 *   gcloud auth application-default login
 *   (or GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json)
 *
 * Exit codes:
 *   0  every shape answered — all required composites are READY
 *   1  at least one shape failed with code 9 (missing index or still building)
 *   2  the check could not run: usage, ADC/setup, or a non-index read error
 *
 * No writes, no document reads beyond limit(1) per shape.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FUNCTIONS_ROOT = path.join(REPO_ROOT, "functions");

/** gRPC status raised by Firestore when a required composite is missing. */
export const FAILED_PRECONDITION = 9;

export const EXIT_OK = 0;
export const EXIT_INDEX_MISSING = 1;
export const EXIT_SETUP_ERROR = 2;

/**
 * The six states the POS pending-alert worker scans newest-first. Kept in
 * lockstep with `ALERT_STATUSES` in
 * `functions/src/modules/petpooja/posPendingAlerts.ts`; the contract test in
 * `functions/tests/index-shapes.contract.test.ts` fails if the two drift.
 */
export const ALERT_STATUSES = [
  "pending_retry",
  "processing",
  "accepted_unconfirmed",
  "blocked_configuration",
  "reconciliation_required",
  "failed",
];

/**
 * One entry per composite-dependent query shape the backend depends on.
 *
 * `filters` / `orderBy` mirror the source call chain; `source` is the file the
 * contract test reads to prove the shape is not orphaned. `limit(1)` is applied
 * by `checkShape`, so a shape never reads more than one document and never
 * needs matching data to exist — the index check happens at query planning,
 * before any row is returned.
 */
export const INDEX_SHAPES = [
  ...ALERT_STATUSES.map((status) => ({
    id: `orders_petpooja_status_${status}_created_at_desc`,
    collection: "orders",
    filters: [{ field: "petpoojaStatus", op: "==", value: status }],
    orderBy: { field: "createdAt", direction: "desc" },
    purpose: `POS pending-alert scan for ${status} (newest-first)`,
    source: "src/modules/petpooja/posPendingAlerts.ts",
  })),
  {
    id: "orders_petpooja_status_pending_retry_created_at_asc",
    collection: "orders",
    filters: [{ field: "petpoojaStatus", op: "==", value: "pending_retry" }],
    orderBy: { field: "createdAt", direction: "asc" },
    purpose: "Petpooja retry scheduler drains pending_retry oldest-first",
    source: "src/modules/petpooja/petpooja.scheduler.ts",
  },
  {
    id: "orders_branch_id_settlement_effective_at_ms_asc",
    collection: "orders",
    filters: [
      // Sentinel: no real branch has this id. The query planner still has to
      // resolve (branchId, settlementEffectiveAtMs) before it can run.
      { field: "branchId", op: "==", value: "__verify_indexes_no_such_branch__" },
      { field: "settlementEffectiveAtMs", op: ">=", value: 0 },
      { field: "settlementEffectiveAtMs", op: "<", value: Number.MAX_SAFE_INTEGER },
    ],
    orderBy: { field: "settlementEffectiveAtMs", direction: "asc" },
    purpose: "branch settlement month scan (one order per branch-month page)",
    source: "src/modules/settlements/settlementService.ts",
  },
  {
    id: "orders_branch_id_created_at_asc",
    collection: "orders",
    filters: [
      // Sentinel: no real branch has this id. The legacy settlement/payout
      // month scans filter branchId == and createdAt range, ordered oldest-first.
      // Timestamp bounds (not 0 / MAX_SAFE_INTEGER) so the live query is
      // type-compatible with the Timestamp field the source passes.
      { field: "branchId", op: "==", value: "__verify_indexes_no_such_branch__" },
      { field: "createdAt", op: ">=", value: new Date("2026-12-01T00:00:00.000Z") },
      { field: "createdAt", op: "<", value: new Date("2027-01-01T00:00:00.000Z") },
    ],
    orderBy: { field: "createdAt", direction: "asc" },
    purpose: "legacy un-stamped settlement/payout month scan (branchId + createdAt range)",
    source: "src/modules/settlements/settlementService.ts",
  },
  {
    id: "orders_payment_channel_razorpay_capture_unresolved_created_at_asc",
    collection: "orders",
    filters: [
      { field: "paymentChannel", op: "==", value: "razorpay" },
      { field: "settlementCaptureUnresolved", op: "==", value: true },
    ],
    orderBy: { field: "createdAt", direction: "asc" },
    purpose: "settlement capture recovery sweep (unresolved razorpay captures)",
    source: "src/modules/payments/settlementCaptureRecovery.ts",
  },
  {
    id: "support_tickets_customer_id_created_at_desc",
    collection: "support_tickets",
    filters: [{ field: "customerId", op: "==", value: "__verify_indexes_no_such_customer__" }],
    orderBy: { field: "createdAt", direction: "desc" },
    purpose: "ticket spam guard (customer's newest 25 tickets)",
    source: "src/modules/tickets/tickets.service.ts",
  },
  {
    id: "support_tickets_status_in_created_at_asc",
    collection: "support_tickets",
    filters: [
      { field: "status", op: "in", value: ["open", "escalated", "in_progress"] },
    ],
    orderBy: { field: "createdAt", direction: "asc" },
    purpose: "ticket reminder/escalation ladder (oldest unresolved first)",
    source: "src/modules/tickets/ticketReminder.scheduler.ts",
  },
  {
    // The reminder worker ALSO scans the NEWEST slice with the DESCENDING
    // composite (pending escalation notices). The preflight used to probe only
    // the ASCENDING variant, so a missing DESC index would have surfaced in
    // production exactly like the 2026-12-04 POS alert outage.
    id: "support_tickets_status_in_created_at_desc",
    collection: "support_tickets",
    filters: [
      { field: "status", op: "in", value: ["open", "escalated", "in_progress"] },
    ],
    orderBy: { field: "createdAt", direction: "desc" },
    purpose: "ticket reminder newest-page scan (pending escalation notices)",
    source: "src/modules/tickets/ticketReminder.scheduler.ts",
  },
  {
    // The notice-retry lanes query the two marker fields newest-first. Their
    // composites are declared but were never PROBED, so a missing/dropped
    // index would only surface as the worker's unordered fallback in prod.
    id: "support_tickets_pending_customer_escalation_notice_open_updated_at_desc",
    collection: "support_tickets",
    filters: [{ field: "pendingCustomerEscalationNoticeOpen", op: "==", value: true }],
    orderBy: { field: "updatedAt", direction: "desc" },
    purpose: "pending customer-escalation notice retry queue (newest first)",
    source: "src/modules/tickets/ticketReminder.scheduler.ts",
  },
  {
    id: "support_tickets_pending_resolution_notice_open_updated_at_desc",
    collection: "support_tickets",
    filters: [{ field: "pendingResolutionNoticeOpen", op: "==", value: true }],
    orderBy: { field: "updatedAt", direction: "desc" },
    purpose: "pending resolution notice retry queue (newest first)",
    source: "src/modules/tickets/ticketReminder.scheduler.ts",
  },
  {
    id: "account_pii_anonymisation_evidence_retry_pending_last_run_at_asc",
    collection: "account_pii_anonymisation",
    filters: [{ field: "evidenceRetryPending", op: "==", value: true }],
    orderBy: { field: "lastRunAt", direction: "asc" },
    purpose: "DPDP evidence erasure retry queue (oldest attempt first)",
    source: "src/modules/auth/triggers.ts",
  },
  {
    id: "account_pii_anonymisation_complete_last_run_at_asc",
    collection: "account_pii_anonymisation",
    filters: [{ field: "complete", op: "==", value: false }],
    orderBy: { field: "lastRunAt", direction: "asc" },
    purpose: "incomplete-erasure reconciliation sweep (oldest incomplete row first)",
    source: "src/modules/auth/erasureSweep.ts",
  },
  {
    // Collection GROUP query: the deleted author's messages must be found even
    // after they were removed from the thread's participantIds.
    id: "messages_sender_id_collection_group",
    collection: "messages",
    collectionGroup: true,
    filters: [{ field: "senderId", op: "==", value: "__verify_indexes_no_such_sender__" }],
    orderBy: { field: "senderId", direction: "asc" },
    purpose: "account erasure scrubs a deleted author's chat messages across every thread",
    source: "src/modules/auth/accountAnonymisation.ts",
  },
  {
    id: "order_ratings_branch_id_created_at_desc",
    collection: "order_ratings",
    filters: [
      // Sentinel: no real branch has this id. Planning the query still requires
      // the (branchId ASC, createdAt DESC) composite used by the partner read.
      { field: "branchId", op: "==", value: "__verify_indexes_no_such_branch__" },
    ],
    orderBy: { field: "createdAt", direction: "desc" },
    purpose: "partner branch ratings read: newest ratings for one branch, bounded by limit",
    source: "src/modules/ratings/ratingsReadService.ts",
  },
  {
    id: "coupon_redemptions_code_reserved_at_ms_desc",
    collection: "coupon_redemptions",
    filters: [
      { field: "code", op: "==", value: "__verify_indexes_no_such_code__" },
    ],
    orderBy: { field: "reservedAtMs", direction: "desc" },
    purpose: "staff coupon usage panel: newest redemptions for one code",
    source: "src/modules/coupons/couponService.ts",
  },
  {
    id: "petpooja_sync_logs_store_id_created_at_desc",
    collection: "petpooja_sync_logs",
    filters: [
      { field: "storeId", op: "==", value: "__verify_indexes_no_such_store__" },
    ],
    orderBy: { field: "createdAt", direction: "desc" },
    purpose: "Petpooja status badge: newest sync log per store",
    source: "src/modules/petpooja/status.ts",
  },
  {
    id: "branch_secrets_petpooja_store_id_branch_id_asc",
    collection: "branch_secrets",
    filters: [
      { field: "petpoojaStoreId", op: "==", value: "__verify_indexes_no_such_store__" },
    ],
    orderBy: { field: "branchId", direction: "asc" },
    purpose: "outlet binding lookup by verified Petpooja store id",
    source: "src/modules/branches/branchSecrets.ts",
  },
  {
    id: "branch_secrets_petpooja_rest_id_branch_id_asc",
    collection: "branch_secrets",
    filters: [
      { field: "petpoojaRestId", op: "==", value: "__verify_indexes_no_such_rest__" },
    ],
    orderBy: { field: "branchId", direction: "asc" },
    purpose: "outlet binding lookup by Petpooja rest id (alphanumeric form)",
    source: "src/modules/branches/branchSecrets.ts",
  },
  {
    id: "branches_petpooja_store_id_branch_id_asc",
    collection: "branches",
    filters: [
      { field: "petpoojaStoreId", op: "==", value: "__verify_indexes_no_such_store__" },
    ],
    orderBy: { field: "branchId", direction: "asc" },
    purpose: "legacy outlet binding lookup by Petpooja store id",
    source: "src/modules/branches/branchSecrets.ts",
  },
  {
    id: "branches_petpooja_rest_id_branch_id_asc",
    collection: "branches",
    filters: [
      { field: "petpoojaRestId", op: "==", value: "__verify_indexes_no_such_rest__" },
    ],
    orderBy: { field: "branchId", direction: "asc" },
    purpose: "legacy outlet binding lookup by Petpooja rest id",
    source: "src/modules/branches/branchSecrets.ts",
  },
];

/**
 * Client-only query shapes (declared in the Partner app, checked against the
 * same shared Firestore project/indexes). Kept separate from INDEX_SHAPES
 * because the Functions index-shape contract test walks INDEX_SHAPES against
 * functions/src/ only.
 */
export const PARTNER_INDEX_SHAPES = [
  {
    id: "pos_sync_divergences_branch_id_updated_at_desc",
    collection: "pos_sync_divergences",
    filters: [
      // Sentinel: no real branch has this id. The Partner divergence panel
      // listens to (branchId ==, updatedAt desc); without the composite the
      // listener fails with FAILED_PRECONDITION and the panel never appears.
      { field: "branchId", op: "==", value: "__verify_indexes_no_such_branch__" },
    ],
    orderBy: { field: "updatedAt", direction: "desc" },
    purpose: "partner POS-sync divergence ledger: newest divergences for one outlet",
    source: "burgonomics-partner/src/features/menu/services/posSyncDivergence.ts",
  },
];

/** Every composite-dependent shape the preflight runs (server + shared client). */
export const ALL_INDEX_SHAPES = [...INDEX_SHAPES, ...PARTNER_INDEX_SHAPES];

const USAGE = `Firestore composite-index preflight for the Burgonomics Functions backend.

Runs every composite-dependent query shape the backend executes, read-only and
limit(1), against the named project using Application Default Credentials.

usage: node scripts/verify-firestore-indexes.mjs --project <projectId>

  --project <id>  REQUIRED. Target project, e.g. burgonomics-7faa8.
  --help          Print this help and exit 0.

Exit codes:
  0  every shape answered — all required composites are READY
  1  a shape failed with code ${FAILED_PRECONDITION} (FAILED_PRECONDITION): composite missing or still building
  2  the check could not run (usage, ADC/setup, or a non-index read error)

Credentials: gcloud auth application-default login
             or GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json`;

/**
 * Parse the CLI. Exported so the contract test can pin the "--project is
 * required" rule without spawning the process.
 */
export function parseArgs(argv) {
  const parsed = { project: null, help: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--project") {
      const value = argv[index + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("--project requires a value");
      }
      parsed.project = value;
      index++;
      continue;
    }
    if (arg.startsWith("--project=")) {
      parsed.project = arg.slice("--project=".length) || null;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return parsed;
}

/**
 * firebase-admin is installed in `functions/node_modules`, while this script
 * lives at the repository root. Resolve from the Functions package so the
 * deploy-time dependency is the only one used (no duplicate copy, no extra
 * install step).
 */
function requireAdmin(subpath) {
  const requireFromFunctions = createRequire(path.join(FUNCTIONS_ROOT, "package.json"));
  return requireFromFunctions(subpath);
}

/** ADC-backed Firestore client for the explicitly named project. */
export function connectFirestore(projectId) {
  const { applicationDefault, getApps, initializeApp } = requireAdmin("firebase-admin/app");
  const { getFirestore } = requireAdmin("firebase-admin/firestore");
  const existing = getApps().find((app) => app.name === "verify-firestore-indexes");
  const app =
    existing ||
    initializeApp(
      { credential: applicationDefault(), projectId },
      "verify-firestore-indexes"
    );
  return getFirestore(app);
}

/** Build the real query for one shape. No writes, never more than one doc. */
export function buildQuery(db, shape) {
  let query = shape.collectionGroup
    ? db.collectionGroup(shape.collection)
    : db.collection(shape.collection);
  for (const filter of shape.filters) {
    query = query.where(filter.field, filter.op, filter.value);
  }
  return query.orderBy(shape.orderBy.field, shape.orderBy.direction).limit(1);
}

/**
 * Run one shape. Returns a plain result object instead of throwing, so the
 * caller can report EVERY shape (a single missing index must not hide the
 * state of the others).
 */
export async function checkShape(db, shape) {
  const startedAt = Date.now();
  try {
    await buildQuery(db, shape).get();
    return {
      id: shape.id,
      purpose: shape.purpose,
      ok: true,
      code: null,
      message: null,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const code = err && err.code !== undefined && err.code !== null ? Number(err.code) : null;
    return {
      id: shape.id,
      purpose: shape.purpose,
      // A non-numeric code (e.g. "not-found") is never an index verdict.
      ok: false,
      code: Number.isFinite(code) ? code : null,
      message: String((err && err.message) || err),
      durationMs: Date.now() - startedAt,
    };
  }
}

function oneLine(text, maxLength = 220) {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat;
}

export function formatResult(result) {
  if (result.ok) {
    return `OK    ${result.id}  (${result.purpose})`;
  }
  const code = result.code === null ? "no-code" : String(result.code);
  return `FAIL  ${result.id}  (${result.purpose})  code=${code} ${oneLine(result.message)}`;
}

/** Exit code for a completed run. 1 is reserved for an index verdict. */
export function exitCodeFor(results) {
  const failed = results.filter((result) => !result.ok);
  if (failed.length === 0) return EXIT_OK;
  if (failed.some((result) => result.code === FAILED_PRECONDITION)) {
    return EXIT_INDEX_MISSING;
  }
  return EXIT_SETUP_ERROR;
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n\n${USAGE}\n`);
    return EXIT_SETUP_ERROR;
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT_OK;
  }
  if (!parsed.project) {
    process.stderr.write(`error: --project is required\n\n${USAGE}\n`);
    return EXIT_SETUP_ERROR;
  }

  let db;
  try {
    db = connectFirestore(parsed.project);
  } catch (err) {
    process.stderr.write(
      `error: could not initialise Firestore for project "${parsed.project}": ` +
        `${(err && err.message) || err}\n` +
        "fix: gcloud auth application-default login  (or set GOOGLE_APPLICATION_CREDENTIALS)\n"
    );
    return EXIT_SETUP_ERROR;
  }

  process.stdout.write(
    `project: ${parsed.project}\n` +
      `shapes : ${ALL_INDEX_SHAPES.length} composite-dependent queries (read-only, limit(1))\n\n`
  );

  const results = [];
  for (const shape of ALL_INDEX_SHAPES) {
    // Sequential on purpose: one shape's failure never hides another's result,
    // and one limit(1) read per shape is not worth a concurrency pool.
    const result = await checkShape(db, shape);
    results.push(result);
    process.stdout.write(`${formatResult(result)}\n`);
  }

  const failed = results.filter((result) => !result.ok);
  const indexFaults = failed.filter((result) => result.code === FAILED_PRECONDITION);
  const otherFaults = failed.filter((result) => result.code !== FAILED_PRECONDITION);

  process.stdout.write(
    `\n${results.length} shapes: ${results.length - failed.length} OK, ${failed.length} FAIL\n`
  );

  if (indexFaults.length > 0) {
    process.stdout.write(
      `RESULT: FAIL — ${indexFaults.length} shape(s) returned code ${FAILED_PRECONDITION} ` +
        "(FAILED_PRECONDITION). A required composite index is missing or not READY. " +
        "Do NOT deploy; run `firebase firestore:indexes --project " +
        `${parsed.project}\` and re-run this check once every index is READY.\n`
    );
    return EXIT_INDEX_MISSING;
  }
  if (otherFaults.length > 0) {
    process.stdout.write(
      `RESULT: COULD NOT VERIFY — ${otherFaults.length} shape(s) failed for a non-index reason ` +
        "(credentials, network, permissions). No index verdict was reached; fix the environment " +
        "and re-run.\n"
    );
    return EXIT_SETUP_ERROR;
  }

  process.stdout.write(
    "RESULT: OK — every composite the backend depends on answered this project.\n"
  );
  return EXIT_OK;
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  process.argv[1].toLowerCase().endsWith("verify-firestore-indexes.mjs");

if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`error: unexpected failure: ${(err && err.message) || err}\n`);
      process.exitCode = EXIT_SETUP_ERROR;
    }
  );
}
