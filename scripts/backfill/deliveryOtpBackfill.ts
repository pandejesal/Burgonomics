/**
 * ONE-OFF, REVIEWED ops migration — NOT deployed, NOT run by the code change.
 *
 * Legacy `orders/{id}` documents can carry a plaintext `deliveryOtp` that
 * every order reader can see. Verification now refuses such documents until a
 * verifier exists (403/OTP_REQUIRED), so this script converts the old code into
 * a hash and deletes the plaintext field. It NEVER invents or rewrites a code:
 * the hash uses the legacy unsalted payload that the verifier still supports
 * when `deliveryOtpVersion` is absent.
 *
 * Dry-run is the DEFAULT; writing requires an explicit `--apply` AND
 * `OTP_HMAC_SECRET` (the same secret the Cloud Functions verifier uses), an
 * explicit target project (`BACKFIRE_PROJECT` or `--project <id>`), and a
 * non-empty receipt path (`BACKFILL_RECEIPT_PATH` or `--receipt <path>`).
 * Production additionally requires `ALLOW_PROD_OTP_SCRUB=true` AND
 * `--project burgonomics-prod` on the command line.
 * A consumed order, or one that already has a verifier, only gets its
 * redundant plaintext scrubbed — its live verifier is never replaced.
 *
 *   DRY RUN (no writes):
 *     OTP_HMAC_SECRET=... BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       node scripts/backfill/dist/deliveryOtpBackfill.js
 *   APPLY:
 *     OTP_HMAC_SECRET=... BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       BACKFILL_RECEIPT_PATH=./otp-receipt.json \
 *       node scripts/backfill/dist/deliveryOtpBackfill.js --apply --project burgonomics-7faa8
 *
 * Build first: `npm --prefix functions run backfill:delivery-otp` runs a
 * dry-run; append `-- --apply --project <id>` (npm passes it through) to write.
 */
import { createHmac } from "crypto";
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { FieldPath, FieldValue, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import * as path from "path";

export const STAGING_PROJECT = "burgonomics-7faa8";
export const PRODUCTION_PROJECT = "burgonomics-prod";

/** Named app per target project: never uses an ambient default app. */
export function backfillAppName(projectId: string): string {
  return `delivery-otp-backfill-${projectId}`;
}

export function assertNoAmbientProjectMismatch(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!projectId || !projectId.trim()) {
    throw new Error("Refusing: target projectId must be a non-empty string");
  }
  for (const key of ["GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT"] as const) {
    const ambient = String(env[key] || "").trim();
    if (ambient && ambient !== projectId) {
      throw new Error(`Refusing: ${key}=${ambient} conflicts with target project ${projectId}`);
    }
  }
}

export function initialiseBackfillApp(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env
): App {
  const targetProject = String(projectId || "").trim();
  assertNoAmbientProjectMismatch(targetProject, env);
  const name = backfillAppName(targetProject);
  const existing = getApps().find((app) => app.name === name);
  if (existing) {
    if (existing.options?.projectId !== targetProject) {
      throw new Error(`Refusing: named app ${name} does not match ${targetProject}`);
    }
    return existing;
  }
  return initializeApp({ projectId: targetProject }, name);
}

/**
 * Binds the OTP migration to an explicit, validated target project. Production
 * is never touched from an env var alone: it needs BOTH `ALLOW_PROD_OTP_SCRUB=true`
 * and the literal CLI flag `--project burgonomics-prod`.
 */
export function assertOtpBackfillTarget(options: {
  projectId?: string;
  explicitProjectFlag?: boolean;
  allowProdOtpScrub?: boolean;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options.env ?? process.env;
  const projectId = String(options.projectId || "").trim();
  if (!projectId) {
    throw new Error(
      "Refusing: an explicit target project is required (set BACKFIRE_PROJECT=<projectId> or pass --project <id>)"
    );
  }
  assertNoAmbientProjectMismatch(projectId, env);
  if (projectId === PRODUCTION_PROJECT) {
    const allowProd = options.allowProdOtpScrub === true || env.ALLOW_PROD_OTP_SCRUB === "true";
    if (!allowProd || options.explicitProjectFlag !== true) {
      throw new Error(
        `Refusing: target ${PRODUCTION_PROJECT} requires ALLOW_PROD_OTP_SCRUB=true AND --project ${PRODUCTION_PROJECT}`
      );
    }
  }
  return projectId;
}

export const PLAINTEXT_FIELD = "deliveryOtp";
export const HASH_FIELD = "deliveryOtpHash";
export const VERSION_FIELD = "deliveryOtpVersion";
export const CONSUMED_FIELD = "deliveryOtpConsumedAt";

export type BackfillAction = "hash" | "scrub" | "skip";

export interface DeliveryOtpBackfillPlan {
  readonly orderId: string;
  readonly action: BackfillAction;
  /** Legacy verifier to write; present only for `hash`. */
  readonly hash?: string;
  readonly reason: string;
}

export interface DeliveryOtpBackfillSummary {
  readonly mode: "plan" | "apply";
  readonly scanned: number;
  readonly hashed: number;
  readonly scrubbed: number;
  readonly skipped: number;
  readonly plans: readonly DeliveryOtpBackfillPlan[];
}

export function assertOtpHmacSecret(secret: string | undefined): asserts secret is string {
  if (typeof secret !== "string" || secret.trim().length === 0) {
    throw new Error("OTP_HMAC_SECRET is required for the delivery OTP backfill (dry-run or apply)");
  }
}

/** Legacy verifier shape: HMAC over the bare 4-digit code, no order binding. */
function legacyHash(otp: string, secret: string): string {
  return createHmac("sha256", secret).update(otp).digest("hex");
}

/** Pure: decides what one order needs. No I/O, no secret logged. */
export function planDeliveryOtpBackfill(orderId: string, data: unknown, secret: string): DeliveryOtpBackfillPlan {
  assertOtpHmacSecret(secret);
  const doc = data !== null && typeof data === "object" && !Array.isArray(data)
    ? data as Record<string, unknown>
    : {};
  const plaintext = typeof doc[PLAINTEXT_FIELD] === "string" ? doc[PLAINTEXT_FIELD].trim() : "";
  if (!plaintext) return { orderId, action: "skip", reason: "no plaintext OTP" };
  if (!/^[0-9]{4}$/.test(plaintext)) return { orderId, action: "skip", reason: "malformed plaintext OTP" };
  if (doc[HASH_FIELD] != null || doc[VERSION_FIELD] != null) {
    return { orderId, action: "scrub", reason: "verifier already present — plaintext is redundant" };
  }
  if (doc[CONSUMED_FIELD] != null) {
    return { orderId, action: "scrub", reason: "OTP already consumed — never mint a verifier for it" };
  }
  return { orderId, action: "hash", hash: legacyHash(plaintext, secret), reason: "legacy plaintext OTP" };
}

/** Reads every order. NEVER writes in this function. */
export async function planDeliveryOtpBackfillAll(
  db: any,
  secret: string,
  pageSize = 300
): Promise<DeliveryOtpBackfillSummary> {
  assertOtpHmacSecret(secret);
  const plans: DeliveryOtpBackfillPlan[] = [];
  let cursor: any = null;
  for (;;) {
    let query: any = db.collection("orders").orderBy(FieldPath.documentId()).limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    const docs: any[] = snapshot?.docs ?? [];
    if (docs.length === 0) break;
    for (const doc of docs) plans.push(planDeliveryOtpBackfill(doc.id, doc.data?.() ?? {}, secret));
    if (docs.length < pageSize) break;
    cursor = docs[docs.length - 1];
  }
  return summarize("plan", plans);
}

function summarize(mode: "plan" | "apply", plans: readonly DeliveryOtpBackfillPlan[]): DeliveryOtpBackfillSummary {
  return {
    mode,
    scanned: plans.length,
    hashed: plans.filter((plan) => plan.action === "hash").length,
    scrubbed: plans.filter((plan) => plan.action === "scrub").length,
    skipped: plans.filter((plan) => plan.action === "skip").length,
    plans,
  };
}

/**
 * Applies plans with a fresh per-document read: an order changed since planning
 * is re-evaluated and can never get a stale hash written over a new verifier.
 */
function writeOtpReceipt(receiptPath: string, summary: DeliveryOtpBackfillSummary): void {
  const dir = path.dirname(receiptPath);
  if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
  const tmp = `${receiptPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(summary, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, receiptPath);
}

export async function applyDeliveryOtpBackfill(
  db: any,
  plans: readonly DeliveryOtpBackfillPlan[],
  secret: string,
  options: { receiptPath?: string } = {}
): Promise<DeliveryOtpBackfillSummary> {
  assertOtpHmacSecret(secret);
  const receiptPath = String(options.receiptPath || "").trim();
  const applied: DeliveryOtpBackfillPlan[] = [];
  for (const planned of plans) {
    const ref = db.collection("orders").doc(planned.orderId);
    const snapshot = await ref.get();
    if (!snapshot?.exists) {
      applied.push({ orderId: planned.orderId, action: "skip", reason: "order no longer exists" });
      continue;
    }
    const current = planDeliveryOtpBackfill(planned.orderId, snapshot.data?.() ?? {}, secret);
    if (current.action === "skip") {
      applied.push(current);
      continue;
    }
    // An apply-only scrub when the planner saw `hash` (or vice versa) is not
    // silently downgraded: re-plan and let the fresh state decide.
    const patch: Record<string, unknown> = { [PLAINTEXT_FIELD]: FieldValue.delete() };
    if (current.action === "hash") patch[HASH_FIELD] = current.hash;
    await ref.update(patch);
    applied.push(current);
  }
  const summary = summarize("apply", applied);
  if (receiptPath) writeOtpReceipt(receiptPath, summary);
  return summary;
}

export interface DeliveryOtpCliArgs {
  mode: "plan" | "apply";
  projectId?: string;
  explicitProjectFlag: boolean;
  receiptPath?: string;
}

export function parseBackfillArgs(argv: readonly string[]): DeliveryOtpCliArgs {
  const args = argv.filter((arg) => arg.length > 0);
  let mode: "plan" | "apply" = "plan";
  let projectId: string | undefined;
  let explicitProjectFlag = false;
  let receiptPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--apply") {
      mode = "apply";
      continue;
    }
    if (arg === "--project" || arg === "--receipt") {
      const value = String(args[i + 1] || "").trim();
      if (!value || value.startsWith("--")) {
        throw new Error(`Refusing: ${arg} requires a non-empty value`);
      }
      i += 1;
      if (arg === "--project") {
        projectId = value;
        explicitProjectFlag = true;
      } else {
        receiptPath = value;
      }
      continue;
    }
    if (arg.startsWith("--project=") || arg.startsWith("--receipt=")) {
      const eq = arg.indexOf("=");
      const value = arg.slice(eq + 1).trim();
      if (!value) throw new Error(`Refusing: ${arg.slice(0, eq)} requires a non-empty value`);
      if (arg.startsWith("--project=")) {
        projectId = value;
        explicitProjectFlag = true;
      } else {
        receiptPath = value;
      }
      continue;
    }
    throw new Error(
      "Refusing: dry-run is the default; pass only --apply, --project <id> and --receipt <path>"
    );
  }
  return { mode, projectId, explicitProjectFlag, receiptPath };
}

export function parseBackfillMode(argv: readonly string[]): "plan" | "apply" {
  return parseBackfillArgs(argv).mode;
}

export interface DeliveryOtpRunOptions {
  projectId?: string;
  explicitProjectFlag?: boolean;
  receiptPath?: string;
  allowProdOtpScrub?: boolean;
  env?: NodeJS.ProcessEnv;
}

export async function runDeliveryOtpBackfill(
  db: any,
  argv: readonly string[],
  secret: string | undefined,
  options: DeliveryOtpRunOptions = {}
): Promise<DeliveryOtpBackfillSummary> {
  assertOtpHmacSecret(secret);
  const args = parseBackfillArgs(argv);
  if (args.mode === "plan") return planDeliveryOtpBackfillAll(db, secret);

  const env = options.env ?? process.env;
  const projectId = assertOtpBackfillTarget({
    projectId: options.projectId ?? args.projectId ?? env.BACKFIRE_PROJECT,
    explicitProjectFlag: options.explicitProjectFlag ?? args.explicitProjectFlag,
    allowProdOtpScrub: options.allowProdOtpScrub,
    env,
  });
  const receiptPath = String(
    options.receiptPath || args.receiptPath || env.BACKFILL_RECEIPT_PATH || ""
  ).trim();
  if (!receiptPath) {
    throw new Error(
      `Refusing: apply on ${projectId} needs a non-empty receipt path (BACKFILL_RECEIPT_PATH or --receipt <path>) before any write`
    );
  }
  const planned = await planDeliveryOtpBackfillAll(db, secret);
  return applyDeliveryOtpBackfill(db, planned.plans, secret, { receiptPath });
}

export async function cli(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv.slice(2)
): Promise<void> {
  assertOtpHmacSecret(env.OTP_HMAC_SECRET);
  const args = parseBackfillArgs(argv);
  const projectId = assertOtpBackfillTarget({
    projectId: args.projectId || env.BACKFIRE_PROJECT,
    explicitProjectFlag: args.explicitProjectFlag,
    allowProdOtpScrub: env.ALLOW_PROD_OTP_SCRUB === "true",
    env,
  });
  const receiptPath = String(args.receiptPath || env.BACKFILL_RECEIPT_PATH || "").trim();
  if (args.mode === "apply" && !receiptPath) {
    throw new Error(
      "Refusing: --apply requires BACKFILL_RECEIPT_PATH or --receipt <path> before any write"
    );
  }
  // Named app bound to the validated target project — never ambient default ADC.
  const app = initialiseBackfillApp(projectId, env);
  const db = getFirestore(app);
  const summary = await runDeliveryOtpBackfill(db, argv, env.OTP_HMAC_SECRET, {
    projectId,
    explicitProjectFlag: args.explicitProjectFlag,
    receiptPath,
    allowProdOtpScrub: env.ALLOW_PROD_OTP_SCRUB === "true",
    env,
  });
  // Hashes are credential derivatives: report decisions, never the hash.
  const publicPlans = summary.plans.map(({ orderId, action, reason }) => ({ orderId, action, reason }));
  console.log(JSON.stringify({ ...summary, projectId, plans: publicPlans }));
}

if (typeof require !== "undefined" && require.main === module) {
  void cli().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
