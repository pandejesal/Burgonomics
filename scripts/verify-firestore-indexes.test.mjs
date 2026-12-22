/**
 * Contract tests for scripts/verify-firestore-indexes.mjs.
 *
 * The deploy preflight only proves an index is READY if it actually queries
 * every composite-dependent shape. These cases pin the index shapes that were
 * missing from the preflight (legacy settlement/payout orders scan and the
 * Partner POS-sync divergence listener) to their exact query shape and to the
 * matching composite declarations in firestore.indexes.json.
 *
 *   node --test scripts/verify-firestore-indexes.test.mjs
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALL_INDEX_SHAPES,
  INDEX_SHAPES,
  PARTNER_INDEX_SHAPES,
} from "./verify-firestore-indexes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const indexes = JSON.parse(readFileSync(path.join(ROOT, "firestore.indexes.json"), "utf8"));

function compositeIndex(collection, fields) {
  return indexes.indexes.find(
    (index) =>
      index.collectionGroup === collection &&
      index.queryScope === "COLLECTION" &&
      index.fields.length === fields.length &&
      fields.every(
        (field, position) =>
          index.fields[position].fieldPath === field.fieldPath &&
          index.fields[position].order === field.order,
      ),
  );
}

test("orders legacy settlement/payout scan shape (branchId ==, createdAt range asc) is pinned", () => {
  const shape = INDEX_SHAPES.find((candidate) => candidate.id === "orders_branch_id_created_at_asc");
  assert.ok(shape, "orders_branch_id_created_at_asc shape missing from INDEX_SHAPES");
  assert.equal(shape.collection, "orders");
  assert.equal(shape.source, "src/modules/settlements/settlementService.ts");
  assert.ok(existsSync(path.join(ROOT, "functions", shape.source)), `${shape.source} must exist`);
  assert.deepEqual(shape.filters, [
    { field: "branchId", op: "==", value: "__verify_indexes_no_such_branch__" },
    { field: "createdAt", op: ">=", value: new Date("2026-12-01T00:00:00.000Z") },
    { field: "createdAt", op: "<", value: new Date("2027-01-01T00:00:00.000Z") },
  ]);
  assert.deepEqual(shape.orderBy, { field: "createdAt", direction: "asc" });

  assert.ok(
    compositeIndex("orders", [
      { fieldPath: "branchId", order: "ASCENDING" },
      { fieldPath: "createdAt", order: "ASCENDING" },
    ]),
    "firestore.indexes.json must declare the (branchId ASC, createdAt ASC) orders composite",
  );
});

test("Partner pos_sync_divergences shape (branchId ==, updatedAt desc) is pinned", () => {
  const shape = PARTNER_INDEX_SHAPES.find(
    (candidate) => candidate.id === "pos_sync_divergences_branch_id_updated_at_desc",
  );
  assert.ok(shape, "pos_sync_divergences shape missing from PARTNER_INDEX_SHAPES");
  assert.equal(shape.collection, "pos_sync_divergences");
  assert.equal(shape.source, "burgonomics-partner/src/features/menu/services/posSyncDivergence.ts");
  assert.ok(existsSync(path.join(ROOT, shape.source)), `${shape.source} must exist`);
  assert.deepEqual(shape.filters, [
    { field: "branchId", op: "==", value: "__verify_indexes_no_such_branch__" },
  ]);
  assert.deepEqual(shape.orderBy, { field: "updatedAt", direction: "desc" });

  assert.ok(
    compositeIndex("pos_sync_divergences", [
      { fieldPath: "branchId", order: "ASCENDING" },
      { fieldPath: "updatedAt", order: "DESCENDING" },
    ]),
    "firestore.indexes.json must declare the (branchId ASC, updatedAt DESC) pos_sync_divergences composite",
  );
});

test("ALL_INDEX_SHAPES merges server and client shapes without duplicate ids", () => {
  assert.deepEqual(ALL_INDEX_SHAPES, [...INDEX_SHAPES, ...PARTNER_INDEX_SHAPES]);
  const ids = ALL_INDEX_SHAPES.map((shape) => shape.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes("orders_branch_id_created_at_asc"));
  assert.ok(ids.includes("pos_sync_divergences_branch_id_updated_at_desc"));
});
