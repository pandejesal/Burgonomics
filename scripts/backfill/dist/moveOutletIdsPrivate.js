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
exports.PRODUCTION_PROJECT = exports.STAGING_PROJECT = exports.BRANCH_SECRETS_COLLECTION = exports.PRIVATE_COLLECTION = exports.SOURCE_COLLECTIONS = exports.MOVED_FIELDS = void 0;
exports.outletIdsAppName = outletIdsAppName;
exports.planOutletIdMove = planOutletIdMove;
exports.planMoveOutletIdsPrivate = planMoveOutletIdsPrivate;
exports.writeReceipt = writeReceipt;
exports.applyMoveOutletIdsPrivate = applyMoveOutletIdsPrivate;
exports.rollbackMoveOutletIdsPrivate = rollbackMoveOutletIdsPrivate;
exports.parseCliArgs = parseCliArgs;
exports.assertOutletIdsTarget = assertOutletIdsTarget;
exports.initialiseOutletIdsApp = initialiseOutletIdsApp;
exports.cli = cli;
/**
 * ONE-OFF migration: move the two outlet ids off the anonymously-readable
 * store documents into the private copies.
 *
 *   PLAN (default, READ ONLY — nothing is written):
 *     BACKFIRE_PROJECT=burgonomics-7faa8 STAGING_BACKFILL_CONFIRM=yes \
 *       node scripts/backfill/dist/moveOutletIdsPrivate.js
 *
 *   APPLY (private copies FIRST, then delete the public fields):
 *     ... node scripts/backfill/dist/moveOutletIdsPrivate.js \
 *       --apply --receipt ./outlet-ids-rollback.json
 *
 *   ROLLBACK (restore the two public fields from the saved FULL document):
 *     ... node scripts/backfill/dist/moveOutletIdsPrivate.js \
 *       --rollback ./outlet-ids-rollback.json
 *
 *   PRODUCTION (a separate opt-in, required in EVERY mode):
 *     BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes \
 *       node scripts/backfill/dist/moveOutletIdsPrivate.js
 *
 * The plan/apply output contains document ids and field NAMES only — never a
 * restId or a branchId value. The receipt file DOES contain the full before
 * document (it is the rollback source) and must be stored as a secret.
 *
 * The target guard runs BEFORE any Firebase app or Firestore client exists;
 * an unknown project is refused in plan, apply and rollback alike. Once it
 * passes, the CLI uses the NAMED Admin app `outlet-ids-backfill-<project>` —
 * never an ambient default app — and reads through `getFirestore(app)`.
 *
 * Apply refuses to write without a receipt path. It writes the receipt file
 * with every full document BEFORE the first private write, refreshes it after
 * each document, and only deletes a public field after both private copies
 * have been committed.
 */
const app_1 = require("firebase-admin/app");
const firestore_1 = require("firebase-admin/firestore");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
exports.MOVED_FIELDS = ["petpoojaRestId", "partnerBranchId"];
exports.SOURCE_COLLECTIONS = ["stores", "admin_stores"];
exports.PRIVATE_COLLECTION = "admin_stores_private";
exports.BRANCH_SECRETS_COLLECTION = "branch_secrets";
exports.STAGING_PROJECT = "burgonomics-7faa8";
exports.PRODUCTION_PROJECT = "burgonomics-prod";
/** Named app, never the default: an ambient default app must not silently
 * redirect this backfill to another project. */
function outletIdsAppName(projectId) {
    return `outlet-ids-backfill-${projectId}`;
}
function isPresent(value) {
    return typeof value === "string" && value.trim().length > 0;
}
function clone(value) {
    return JSON.parse(JSON.stringify(value ?? {}));
}
function errorCode(err) {
    const code = err?.code;
    return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "UNKNOWN";
}
/** Pure: what would move for one document. Never includes a field value. */
function planOutletIdMove(collection, storeId, data) {
    const doc = data && typeof data === "object" ? data : {};
    return {
        collection,
        storeId,
        // Only a usable string is a move. An empty/non-string key is left alone:
        // apply would neither copy nor need to delete it, so planning it would
        // invent a write and a misleading receipt entry.
        fields: exports.MOVED_FIELDS.filter((field) => field in doc && isPresent(doc[field])),
    };
}
/** Read-only scan of both source collections. */
async function planMoveOutletIdsPrivate(db, pageSize = 300) {
    const result = {
        mode: "plan", scanned: 0, planned: 0, written: 0, skipped: 0, entries: [], receipt: [],
    };
    for (const collection of exports.SOURCE_COLLECTIONS) {
        let cursor = null;
        for (;;) {
            let query = db.collection(collection).orderBy(firestore_1.FieldPath.documentId()).limit(pageSize);
            if (cursor)
                query = query.startAfter(cursor);
            const snap = await query.get();
            const docs = snap?.docs ?? [];
            if (docs.length === 0)
                break;
            for (const doc of docs) {
                result.scanned += 1;
                const plan = planOutletIdMove(collection, String(doc.id), doc.data?.() ?? {});
                if (plan.fields.length === 0) {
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
    }
    return result;
}
/** Persists the receipt before any destructive write. */
function writeReceipt(receiptPath, receipt) {
    const dir = path.dirname(receiptPath);
    if (dir && dir !== ".")
        fs.mkdirSync(dir, { recursive: true });
    const target = `${receiptPath}.tmp`;
    fs.writeFileSync(target, JSON.stringify({
        createdAt: new Date().toISOString(),
        project: String(process.env.BACKFIRE_PROJECT || ""),
        movedFields: exports.MOVED_FIELDS,
        receipt,
    }, null, 2), { mode: 0o600 });
    fs.renameSync(target, receiptPath);
}
/**
 * Applies the plan. Order is strict for EVERY document:
 *   1. full before-document in the receipt file,
 *   2. `admin_stores_private/{id}` merge,
 *   3. `branch_secrets/{branchId}` merge (only when both ids exist),
 *   4. FieldValue.delete() of the two public fields.
 */
async function applyMoveOutletIdsPrivate(db, plans, receiptPath) {
    const result = {
        mode: "apply", scanned: plans.length, planned: plans.length, written: 0, skipped: 0,
        entries: plans, receipt: [],
    };
    if (!receiptPath)
        throw new Error("Refusing: apply needs --receipt <file>");
    // Read the full documents BEFORE writing anything, then persist the rollback
    // source. A crash after this point is recoverable with --rollback.
    for (const plan of plans) {
        const snap = await db.collection(plan.collection).doc(plan.storeId).get();
        if (!snap?.exists) {
            result.skipped += 1;
            continue;
        }
        result.receipt.push({ collection: plan.collection, storeId: plan.storeId, before: clone(snap.data()) });
    }
    writeReceipt(receiptPath, result.receipt);
    for (const entry of result.receipt) {
        const before = entry.before;
        const present = exports.MOVED_FIELDS.filter((field) => field in before && isPresent(before[field]));
        if (present.length === 0) {
            result.skipped += 1;
            continue;
        }
        const restId = before.petpoojaRestId;
        const branchId = before.partnerBranchId;
        const privatePatch = {};
        if (isPresent(restId))
            privatePatch.petpoojaRestId = restId;
        if (isPresent(branchId))
            privatePatch.partnerBranchId = branchId;
        if (Object.keys(privatePatch).length > 0) {
            await db.collection(exports.PRIVATE_COLLECTION).doc(entry.storeId).set(privatePatch, { merge: true });
        }
        if (isPresent(restId) && isPresent(branchId)) {
            await db
                .collection(exports.BRANCH_SECRETS_COLLECTION)
                .doc(String(branchId).trim())
                .set({ petpoojaRestId: String(restId).trim() }, { merge: true });
        }
        const strip = {};
        for (const field of present)
            strip[field] = firestore_1.FieldValue.delete();
        await db.collection(entry.collection).doc(entry.storeId).update(strip);
        entry.applied = true;
        result.written += 1;
        writeReceipt(receiptPath, result.receipt);
    }
    return result;
}
/**
 * Restores ONLY the two moved fields from the saved full document. Other keys
 * in `before` are audit evidence: replaying them would clobber legitimate
 * status/pricing edits made after the apply. The private copies are left in
 * place — they are additive and private-first readers tolerate both states.
 */
async function rollbackMoveOutletIdsPrivate(db, receipt) {
    const entries = Array.isArray(receipt) ? receipt : receipt.receipt ?? [];
    let reverted = 0;
    for (const entry of entries) {
        const restore = {};
        for (const field of exports.MOVED_FIELDS) {
            if (field in (entry.before || {}))
                restore[field] = entry.before[field];
        }
        if (Object.keys(restore).length === 0)
            continue;
        await db.collection(entry.collection).doc(entry.storeId).set(restore, { merge: true });
        reverted += 1;
    }
    return reverted;
}
function parseCliArgs(argv) {
    const args = argv.slice(2);
    let mode = "plan";
    let receiptPath;
    let rollbackPath;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--apply")
            mode = "apply";
        else if (arg === "--plan")
            mode = "plan";
        else if (arg === "--rollback") {
            mode = "rollback";
            const next = args[i + 1];
            if (!next || next.startsWith("--"))
                throw new Error("Refusing: --rollback needs <file>");
            rollbackPath = next;
            i += 1;
        }
        else if (arg === "--receipt") {
            const next = args[i + 1];
            if (!next || next.startsWith("--"))
                throw new Error("Refusing: --receipt needs <file>");
            receiptPath = next;
            i += 1;
        }
        else {
            throw new Error(`Refusing: unknown option ${JSON.stringify(arg)}`);
        }
    }
    return { mode, receiptPath, rollbackPath };
}
/**
 * Two independent opt-ins: staging keeps its original confirmation, production
 * needs the extra `BACKFILL_PROD_CONFIRM=yes`. Any other project id is refused
 * before a Firebase app or Firestore client is created, in EVERY mode.
 */
function assertOutletIdsTarget(env = process.env) {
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
/** Reuse only an explicitly matching named app; never fall back to the default
 * app or to ambient credentials whose target cannot be proven. */
function initialiseOutletIdsApp(target) {
    const projectId = target === "staging" ? exports.STAGING_PROJECT : exports.PRODUCTION_PROJECT;
    const name = outletIdsAppName(projectId);
    const existing = (0, app_1.getApps)().find((app) => app.name === name);
    if (existing) {
        if (!existing.options?.projectId || existing.options.projectId !== projectId) {
            throw new Error(`Refusing: named app ${name} does not match ${projectId}`);
        }
        return existing;
    }
    return (0, app_1.initializeApp)({ projectId }, name);
}
/** Printed output is counts + field NAMES only — no moved value, ever. */
function publicPlan(plan) {
    return { collection: plan.collection, storeId: plan.storeId, fields: plan.fields };
}
async function cli(argv = process.argv, env = process.env) {
    const { mode, receiptPath, rollbackPath } = parseCliArgs(argv);
    // Validate the target BEFORE touching Firebase: a refused project must not
    // create an app or a Firestore client, let alone read a collection.
    const target = assertOutletIdsTarget(env);
    const db = (0, firestore_1.getFirestore)(initialiseOutletIdsApp(target));
    if (mode === "rollback") {
        if (!rollbackPath)
            throw new Error("Refusing: --rollback needs <file>");
        const receipt = JSON.parse(fs.readFileSync(rollbackPath, "utf8"));
        console.log(JSON.stringify({ mode: "rollback", reverted: await rollbackMoveOutletIdsPrivate(db, receipt) }));
        return;
    }
    const planned = await planMoveOutletIdsPrivate(db);
    if (mode === "plan") {
        console.log(JSON.stringify({
            mode: "plan",
            scanned: planned.scanned,
            planned: planned.planned,
            skipped: planned.skipped,
            writes: 0,
            entries: planned.entries.map(publicPlan),
        }));
        return;
    }
    const applied = await applyMoveOutletIdsPrivate(db, planned.entries, receiptPath || "");
    console.log(JSON.stringify({
        mode: "apply",
        scanned: applied.scanned,
        planned: applied.planned,
        written: applied.written,
        skipped: applied.skipped,
        receiptPath,
    }));
}
if (require.main === module) {
    void cli().catch((err) => {
        // Firestore error messages can echo the document: only the CODE is safe.
        console.error(`[moveOutletIdsPrivate] failed code=${errorCode(err)}`);
        process.exitCode = 1;
    });
}
