"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.PRODUCTION_PROJECT = exports.STAGING_PROJECT = exports.DROPPED_FIELDS = exports.MIGRATED_FIELDS = void 0;
exports.backfillAppName = backfillAppName;
exports.initialiseBackfillApp = initialiseBackfillApp;
exports.planBranchMigration = planBranchMigration;
exports.planBranchSecretsMigration = planBranchSecretsMigration;
exports.applyBranchSecretsMigration = applyBranchSecretsMigration;
exports.rollbackBranchSecretsMigration = rollbackBranchSecretsMigration;
exports.assertMigrationTarget = assertMigrationTarget;
exports.cli = cli;
/**
 * ONE-OFF, REVIEWED migration for SEC-11 (A3 finding 1), targeting staging or
 * an explicitly confirmed production project.
 *
 * `branches/*` is readable by every operator role, so the POS/payment
 * identifiers it used to carry are being moved to `branch_secrets/{branchId}`
 * (brand-only rules). This script performs that move for documents that already
 * exist. It is NOT run by this change: the release lane plans, reviews, then
 * applies it.
 *
 *   PLAN  (read-only, the default):
 *     STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       BACKFILL_MODE=plan npx ts-node scripts/backfill/branchSecretsMigration.ts
 *
 *   APPLY (writes; refuses without an explicit receipt path):
 *     STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./branch-secrets-receipt.json \
 *       npx ts-node scripts/backfill/branchSecretsMigration.ts
 *
 *   PRODUCTION (a separate opt-in, required for every mode):
 *     BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes \
 *       BACKFILL_MODE=plan npx ts-node scripts/backfill/branchSecretsMigration.ts
 *
 *   ROLLBACK (restores the moved values into their canonical home):
 *     ... BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./branch-secrets-receipt.json
 *
 * The rules on every write:
 *  - copy `petpooja`, `petpoojaStoreId`, `petpoojaRestId`, `restIDs` into
 *    `branch_secrets`;
 *  - DELETE those four keys from the branch document;
 *  - DELETE `razorpayAccountId` from the branch document and do NOT copy it:
 *    the per-order Route-transfer rail was removed (`src/` has no transfer
 *    writer), so the value is dead weight and a cross-tenant disclosure risk.
 *  - never touch a branch that carries none of these keys.
 *
 * After the target guard passes, the CLI initialises a named Admin app
 * `branch-secrets-backfill-<projectId>`; the default app is never used.
 */
const app_1 = require("firebase-admin/app");
const firestore_1 = require("firebase-admin/firestore");
const fs = __importStar(require("fs"));
exports.MIGRATED_FIELDS = ["petpooja", "petpoojaStoreId", "petpoojaRestId", "restIDs"];
exports.DROPPED_FIELDS = ["razorpayAccountId"];
exports.STAGING_PROJECT = "burgonomics-7faa8";
exports.PRODUCTION_PROJECT = "burgonomics-prod";
/** Named app, never the default: an ambient default app must not silently
 * redirect this backfill to another project. */
function backfillAppName(projectId) {
    return `branch-secrets-backfill-${projectId}`;
}
function initialiseBackfillApp(target) {
    const projectId = target === "staging" ? exports.STAGING_PROJECT : exports.PRODUCTION_PROJECT;
    const name = backfillAppName(projectId);
    const existing = (0, app_1.getApps)().find((app) => app.name === name);
    if (existing) {
        if (existing.options?.projectId && existing.options.projectId !== projectId) {
            throw new Error(`Refusing: named app ${name} targets a different project`);
        }
        return existing;
    }
    return (0, app_1.initializeApp)({ projectId }, name);
}
function isPresent(value) {
    return value !== undefined && value !== null && value !== "";
}
/** Pure: decides what a single branch document needs. No I/O. */
function planBranchMigration(branchId, data) {
    const secret = {};
    const removed = [];
    const dropped = [];
    if (!data || typeof data !== "object") {
        return { branchId, action: "skip", secret, removedFields: removed, droppedFields: dropped };
    }
    for (const field of exports.MIGRATED_FIELDS) {
        if (field in data) {
            if (isPresent(data[field]))
                secret[field] = data[field];
            removed.push(field);
        }
    }
    for (const field of exports.DROPPED_FIELDS) {
        if (field in data) {
            dropped.push(field);
            removed.push(field);
        }
    }
    // Nothing to move and nothing to drop: leave the document alone. A branch
    // that already has `petpoojaStoreId` only inside branch_secrets lands here.
    const hasMovedValues = Object.keys(secret).length > 0;
    const hasAnythingToRemove = removed.length > 0;
    if (!hasMovedValues && !hasAnythingToRemove) {
        return { branchId, action: "skip", secret, removedFields: [], droppedFields: [] };
    }
    return {
        branchId,
        action: "move",
        secret: Object.keys(secret).length > 0 ? { ...secret, branchId } : {},
        removedFields: removed,
        droppedFields: dropped,
    };
}
/** Reads every branch and returns the plans. NEVER writes in this function. */
async function planBranchSecretsMigration(db, pageSize = 300) {
    const result = {
        mode: "plan",
        scanned: 0,
        planned: 0,
        written: 0,
        skipped: 0,
        entries: [],
        receipt: [],
    };
    let cursor = null;
    for (;;) {
        let query = db.collection("branches").orderBy(firestore_1.FieldPath.documentId()).limit(pageSize);
        if (cursor)
            query = query.startAfter(cursor);
        const snap = await query.get();
        const docs = snap?.docs ?? [];
        if (docs.length === 0)
            break;
        for (const doc of docs) {
            result.scanned += 1;
            const plan = planBranchMigration(doc.id, doc.data?.() ?? {});
            if (plan.action === "skip") {
                result.skipped += 1;
                continue;
            }
            result.planned += 1;
            result.entries.push(plan);
        }
        if (docs.length < pageSize)
            break;
        cursor = docs[docs.length - 1];
    }
    return result;
}
/** Applies the plans. Keeps a per-document receipt with the REMOVED VALUES. */
async function applyBranchSecretsMigration(db, plans, receiptPath) {
    const result = {
        mode: "apply",
        scanned: plans.length,
        planned: plans.length,
        written: 0,
        skipped: 0,
        entries: plans,
        receipt: [],
    };
    const del = firestore_1.FieldValue.delete();
    for (const plan of plans) {
        const branchRef = db.collection("branches").doc(plan.branchId);
        const before = await branchRef.get();
        if (!before?.exists) {
            result.skipped += 1;
            continue;
        }
        const current = before.data() ?? {};
        const removed = {};
        const stripPatch = {};
        for (const field of plan.removedFields) {
            if (field in current) {
                removed[field] = current[field];
                stripPatch[field] = del;
            }
        }
        if (Object.keys(removed).length === 0) {
            result.skipped += 1;
            continue;
        }
        if (Object.keys(plan.secret).length > 0) {
            await db.collection("branch_secrets").doc(plan.branchId).set({
                ...plan.secret,
                migratedAt: firestore_1.FieldValue.serverTimestamp(),
                updatedAt: firestore_1.FieldValue.serverTimestamp(),
            }, { merge: true });
        }
        await branchRef.update(stripPatch);
        result.receipt.push({ branchId: plan.branchId, removed, secret: plan.secret });
        result.written += 1;
    }
    if (receiptPath) {
        fs.writeFileSync(receiptPath, JSON.stringify({
            createdAt: new Date().toISOString(),
            project: String(process.env.BACKFIRE_PROJECT || ""),
            migratedFields: exports.MIGRATED_FIELDS,
            droppedFields: exports.DROPPED_FIELDS,
            written: result.written,
            receipt: result.receipt,
        }, null, 2));
    }
    return result;
}
/**
 * Undoes a run by putting the moved values back where the backend READS them
 * today: `branch_secrets/{branchId}`, never the branch document.
 *
 * Why not the branch document: `onBranchWrittenSecretsMirror` (SEC-11 safety
 * net) fires on every `branches/{id}` write, copies `petpooja` /
 * `petpoojaStoreId` / `petpoojaRestId` / `restIDs` back into `branch_secrets` and
 * strips them from the branch again. A rollback written to `branches` is therefore undone one
 * trigger hop later — the stale mirrored copy wins, which is worse than a no-op
 * because it looks successful. Restoring into the canonical doc is the same
 * state the APPLY produced, is safe against the trigger (a `branch_secrets`
 * write is not mirrored anywhere), and keeps the branch document free of
 * identifiers `isStaff()` readers must not see.
 *
 * `razorpayAccountId` is never restored: it is retired (`DROPPED_FIELDS`, no
 * reader in `functions/src`) and re-planting it would recreate the disclosure.
 */
async function rollbackBranchSecretsMigration(db, receipt) {
    const entries = Array.isArray(receipt) ? receipt : receipt.receipt ?? [];
    let reverted = 0;
    for (const entry of entries) {
        const restore = {};
        for (const field of exports.MIGRATED_FIELDS) {
            if (field in entry.removed)
                restore[field] = entry.removed[field];
        }
        if (Object.keys(restore).length === 0)
            continue;
        await db.collection("branch_secrets").doc(entry.branchId).set({
            ...restore,
            branchId: entry.branchId,
            restoredAt: firestore_1.FieldValue.serverTimestamp(),
            updatedAt: firestore_1.FieldValue.serverTimestamp(),
        }, { merge: true });
        reverted += 1;
    }
    return reverted;
}
/**
 * Two independent opt-ins: staging keeps its original confirmation; production
 * needs the extra `BACKFILL_PROD_CONFIRM=yes`. Any other project id is refused
 * before a Firestore client is created, in every mode (plan included).
 */
function assertMigrationTarget(env = process.env) {
    const project = String(env.BACKFIRE_PROJECT || "");
    if (project === exports.STAGING_PROJECT) {
        if (env.STAGING_BACKFILL_CONFIRM !== "yes") {
            throw new Error(`Refusing: set STAGING_BACKFILL_CONFIRM=yes and BACKFIRE_PROJECT=${exports.STAGING_PROJECT}`);
        }
        return "staging";
    }
    if (project === exports.PRODUCTION_PROJECT) {
        if (env.BACKFILL_PROD_CONFIRM !== "yes") {
            throw new Error(`Refusing: production needs BACKFIRE_PROJECT=${exports.PRODUCTION_PROJECT} and BACKFILL_PROD_CONFIRM=yes`);
        }
        return "production";
    }
    throw new Error(`Refusing: BACKFIRE_PROJECT must be ${exports.STAGING_PROJECT} or ${exports.PRODUCTION_PROJECT}`);
}
function mode(env) {
    const raw = String(env.BACKFILL_MODE || "plan").toLowerCase();
    if (raw === "plan" || raw === "apply" || raw === "rollback")
        return raw;
    throw new Error(`Refusing: unknown BACKFILL_MODE ${raw} (plan | apply | rollback)`);
}
async function cli(env = process.env) {
    // Validate the target BEFORE touching Firebase: a refused project must not
    // create an app or a Firestore client, let alone read a collection.
    const target = assertMigrationTarget(env);
    const app = initialiseBackfillApp(target);
    const db = (0, firestore_1.getFirestore)(app);
    const selected = mode(env);
    if (selected === "rollback") {
        const path = env.BACKFILL_ROLLBACK;
        if (!path)
            throw new Error("Refusing: rollback needs BACKFILL_ROLLBACK=<receipt.json>");
        const receipt = JSON.parse(fs.readFileSync(path, "utf8"));
        console.log(JSON.stringify({ reverted: await rollbackBranchSecretsMigration(db, receipt) }));
        return;
    }
    const planned = await planBranchSecretsMigration(db);
    if (selected === "plan") {
        console.log(JSON.stringify({
            mode: "plan",
            scanned: planned.scanned,
            planned: planned.planned,
            skipped: planned.skipped,
            entries: planned.entries,
            writes: 0,
        }));
        return;
    }
    const receiptPath = env.BACKFILL_RECEIPT_PATH;
    if (!receiptPath)
        throw new Error("Refusing: apply needs BACKFILL_RECEIPT_PATH=<receipt.json>");
    const applied = await applyBranchSecretsMigration(db, planned.entries, receiptPath);
    console.log(JSON.stringify({
        mode: "apply",
        scanned: applied.scanned,
        written: applied.written,
        skipped: applied.skipped,
        receiptPath,
    }));
}
if (require.main === module) {
    void cli().catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
}
