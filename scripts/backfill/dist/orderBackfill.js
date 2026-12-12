"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.planOrderBackfill = planOrderBackfill;
exports.runOrderBackfill = runOrderBackfill;
const firestore_1 = require("firebase-admin/firestore");
function isMissing(value) {
    return value === undefined || value === null || value === "";
}
function planOrderBackfill(data) {
    const updates = {};
    const filled = [];
    if (isMissing(data.customerId) && !isMissing(data.userId)) {
        updates.customerId = data.userId;
        filled.push("customerId");
    }
    if (isMissing(data.createdAt) && !isMissing(data.placedAt)) {
        updates.createdAt = data.placedAt;
        filled.push("createdAt");
    }
    if (isMissing(data.updatedAt)) {
        const fallback = !isMissing(data.createdAt)
            ? data.createdAt
            : !isMissing(data.placedAt)
                ? data.placedAt
                : undefined;
        if (fallback !== undefined) {
            updates.updatedAt = fallback;
            filled.push("updatedAt");
        }
    }
    const linkedBranch = data.store?.partnerBranchId;
    if (isMissing(data.branchId) && !isMissing(linkedBranch)) {
        updates.branchId = linkedBranch;
        filled.push("branchId");
    }
    if (filled.length === 0)
        return null;
    return { updates, filled };
}
async function runOrderBackfill(db, opts = {}) {
    const dryRun = opts.dryRun !== false;
    const pageSize = Math.min(Math.max(opts.pageSize ?? 400, 1), 500);
    const maxPages = opts.maxPages ?? 50;
    const summary = { scanned: 0, updated: 0, skipped: 0, dryRun, errors: [] };
    let startAfter;
    for (let page = 0; page < maxPages; page++) {
        let q = db
            .collection("orders")
            .orderBy(firestore_1.FieldPath.documentId())
            .limit(pageSize);
        if (startAfter)
            q = q.startAfter(startAfter);
        let snap;
        try {
            snap = await q.get();
        }
        catch (err) {
            summary.errors.push(`page ${page + 1} read failed: ${err?.message || err}`.slice(0, 300));
            break;
        }
        if (snap.empty)
            break;
        const batch = db.batch();
        let pageWrites = 0;
        snap.forEach((docSnap) => {
            summary.scanned += 1;
            try {
                const plan = planOrderBackfill(docSnap.data() || {});
                if (!plan) {
                    summary.skipped += 1;
                    return;
                }
                if (!dryRun) {
                    batch.set(docSnap.ref, plan.updates, { merge: true });
                    pageWrites += 1;
                }
                summary.updated += 1;
            }
            catch (err) {
                summary.errors.push(`${docSnap.id}: ${err?.message || err}`.slice(0, 300));
            }
        });
        if (!dryRun && pageWrites > 0) {
            try {
                await batch.commit();
            }
            catch (err) {
                summary.errors.push(`page ${page + 1} commit failed: ${err?.message || err}`.slice(0, 300));
            }
        }
        const docs = snap.docs;
        if (docs.length < pageSize)
            break;
        startAfter = docs[docs.length - 1];
    }
    return summary;
}
