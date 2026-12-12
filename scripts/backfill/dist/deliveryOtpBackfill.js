"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CONSUMED_FIELD = exports.VERSION_FIELD = exports.HASH_FIELD = exports.PLAINTEXT_FIELD = void 0;
exports.assertOtpHmacSecret = assertOtpHmacSecret;
exports.planDeliveryOtpBackfill = planDeliveryOtpBackfill;
exports.planDeliveryOtpBackfillAll = planDeliveryOtpBackfillAll;
exports.applyDeliveryOtpBackfill = applyDeliveryOtpBackfill;
exports.parseBackfillMode = parseBackfillMode;
exports.runDeliveryOtpBackfill = runDeliveryOtpBackfill;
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
 * `OTP_HMAC_SECRET` (the same secret the Cloud Functions verifier uses).
 * A consumed order, or one that already has a verifier, only gets its
 * redundant plaintext scrubbed — its live verifier is never replaced.
 *
 *   DRY RUN (no writes):
 *     OTP_HMAC_SECRET=... GOOGLE_APPLICATION_CREDENTIALS=... \
 *       node scripts/backfill/dist/deliveryOtpBackfill.js
 *   APPLY:
 *     OTP_HMAC_SECRET=... GOOGLE_APPLICATION_CREDENTIALS=... \
 *       node scripts/backfill/dist/deliveryOtpBackfill.js --apply
 *
 * Build first: `npm --prefix functions run backfill:delivery-otp` runs a
 * dry-run; append `-- --apply` (npm passes it through) to write.
 */
const crypto_1 = require("crypto");
const app_1 = require("firebase-admin/app");
const firestore_1 = require("firebase-admin/firestore");
exports.PLAINTEXT_FIELD = "deliveryOtp";
exports.HASH_FIELD = "deliveryOtpHash";
exports.VERSION_FIELD = "deliveryOtpVersion";
exports.CONSUMED_FIELD = "deliveryOtpConsumedAt";
function assertOtpHmacSecret(secret) {
    if (typeof secret !== "string" || secret.trim().length === 0) {
        throw new Error("OTP_HMAC_SECRET is required for the delivery OTP backfill (dry-run or apply)");
    }
}
/** Legacy verifier shape: HMAC over the bare 4-digit code, no order binding. */
function legacyHash(otp, secret) {
    return (0, crypto_1.createHmac)("sha256", secret).update(otp).digest("hex");
}
/** Pure: decides what one order needs. No I/O, no secret logged. */
function planDeliveryOtpBackfill(orderId, data, secret) {
    assertOtpHmacSecret(secret);
    const doc = data !== null && typeof data === "object" && !Array.isArray(data)
        ? data
        : {};
    const plaintext = typeof doc[exports.PLAINTEXT_FIELD] === "string" ? doc[exports.PLAINTEXT_FIELD].trim() : "";
    if (!plaintext)
        return { orderId, action: "skip", reason: "no plaintext OTP" };
    if (!/^[0-9]{4}$/.test(plaintext))
        return { orderId, action: "skip", reason: "malformed plaintext OTP" };
    if (doc[exports.HASH_FIELD] != null || doc[exports.VERSION_FIELD] != null) {
        return { orderId, action: "scrub", reason: "verifier already present — plaintext is redundant" };
    }
    if (doc[exports.CONSUMED_FIELD] != null) {
        return { orderId, action: "scrub", reason: "OTP already consumed — never mint a verifier for it" };
    }
    return { orderId, action: "hash", hash: legacyHash(plaintext, secret), reason: "legacy plaintext OTP" };
}
/** Reads every order. NEVER writes in this function. */
async function planDeliveryOtpBackfillAll(db, secret, pageSize = 300) {
    assertOtpHmacSecret(secret);
    const plans = [];
    let cursor = null;
    for (;;) {
        let query = db.collection("orders").orderBy(firestore_1.FieldPath.documentId()).limit(pageSize);
        if (cursor)
            query = query.startAfter(cursor);
        const snapshot = await query.get();
        const docs = snapshot?.docs ?? [];
        if (docs.length === 0)
            break;
        for (const doc of docs)
            plans.push(planDeliveryOtpBackfill(doc.id, doc.data?.() ?? {}, secret));
        if (docs.length < pageSize)
            break;
        cursor = docs[docs.length - 1];
    }
    return summarize("plan", plans);
}
function summarize(mode, plans) {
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
async function applyDeliveryOtpBackfill(db, plans, secret) {
    assertOtpHmacSecret(secret);
    const applied = [];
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
        const patch = { [exports.PLAINTEXT_FIELD]: firestore_1.FieldValue.delete() };
        if (current.action === "hash")
            patch[exports.HASH_FIELD] = current.hash;
        await ref.update(patch);
        applied.push(current);
    }
    return summarize("apply", applied);
}
function parseBackfillMode(argv) {
    const args = argv.filter((arg) => arg.length > 0);
    if (args.length === 0)
        return "plan";
    if (args.length === 1 && args[0] === "--apply")
        return "apply";
    throw new Error("Refusing: dry-run is the default; pass only --apply to write");
}
async function runDeliveryOtpBackfill(db, argv, secret) {
    assertOtpHmacSecret(secret);
    const mode = parseBackfillMode(argv);
    if (mode === "plan")
        return planDeliveryOtpBackfillAll(db, secret);
    const planned = await planDeliveryOtpBackfillAll(db, secret);
    return applyDeliveryOtpBackfill(db, planned.plans, secret);
}
if (require.main === module) {
    void (async () => {
        assertOtpHmacSecret(process.env.OTP_HMAC_SECRET);
        if ((0, app_1.getApps)().length === 0)
            (0, app_1.initializeApp)();
        const summary = await runDeliveryOtpBackfill((0, firestore_1.getFirestore)(), process.argv.slice(2), process.env.OTP_HMAC_SECRET);
        // Hashes are credential derivatives: report decisions, never the hash.
        const publicPlans = summary.plans.map(({ orderId, action, reason }) => ({ orderId, action, reason }));
        console.log(JSON.stringify({ ...summary, plans: publicPlans }));
    })().catch((error) => {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    });
}
