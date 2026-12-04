import assert from "node:assert/strict";
import test from "node:test";
import {
  AuditInputError,
  buildReport,
  classify,
  parseArgs,
  parseClaims,
  shortUidHash,
} from "./audit-staff-rule-access.mjs";

const staff = { role: "developer", isStaff: true };
const active = {
  hasAuthUser: true,
  disabled: false,
  claims: staff,
  hasAdminDoc: true,
  adminRole: "developer",
  active: true,
};

test("--project is mandatory; --help exits before any project check", () => {
  assert.throws(() => parseArgs([]), AuditInputError);
  assert.throws(() => parseArgs(["--project"]), AuditInputError);
  assert.throws(() => parseArgs(["burgonomics-prod"]), AuditInputError);
  assert.deepEqual(parseArgs(["--project", "burgonomics-prod"]), {
    project: "burgonomics-prod",
    help: false,
  });
  assert.deepEqual(parseArgs(["--project=burgonomics-7faa8"]), {
    project: "burgonomics-7faa8",
    help: false,
  });
  assert.deepEqual(parseArgs(["--help"]), { project: null, help: true });
});

test("claims are parsed defensively; malformed JSON cannot grant staff access", () => {
  assert.deepEqual(parseClaims('{"role":"developer"}'), { role: "developer" });
  assert.deepEqual(parseClaims({ role: "support" }), { role: "support" });
  assert.deepEqual(parseClaims("not json"), {});
  assert.deepEqual(parseClaims(null), {});
  assert.deepEqual(parseClaims("[]"), {});
});

test("classifications mirror hasRole() and staffActive() deny paths", () => {
  assert.equal(classify({ ...active, hasAdminDoc: false, adminRole: null }), "MISSING_ADMINS");
  assert.equal(classify({ ...active, adminRole: "Developer" }), "CASE_VARIANT_ROLE");
  assert.equal(classify({ ...active, adminRole: "superadmin" }), "ROLE_MISMATCH");
  assert.equal(classify({ ...active, adminRole: null }), "ROLE_MISMATCH");
  assert.equal(classify({ ...active, active: null }), "INACTIVE_OR_MISSING_USERS");
  assert.equal(classify({ ...active, active: false }), "INACTIVE_OR_MISSING_USERS");
  assert.equal(classify({ ...active, disabled: true }), "INACTIVE_OR_MISSING_USERS");
  assert.equal(classify({ ...active, claims: {} }), "ADMIN_DOC_NO_STAFF_CLAIM");
  assert.equal(classify({ ...active, claims: { role: "customer" } }), "ADMIN_DOC_NO_STAFF_CLAIM");
  assert.equal(classify({ ...active, claims: { role: "developer" } }), "OK");
  assert.equal(classify({ hasAuthUser: false, hasAdminDoc: true, adminRole: "developer" }), "ORPHAN");
  assert.equal(classify({ hasAuthUser: true, hasAdminDoc: false, claims: {}, adminRole: null }), "OK");
});

test("report has only counts, hashed uids and classifications", () => {
  const uid = "a-real-user-uid@example.invalid";
  const report = buildReport([
    { hash: shortUidHash(uid), classification: "MISSING_ADMINS" },
    { hash: shortUidHash("other-uid"), classification: "OK" },
  ]);
  const text = report.lines.join("\n");
  assert.equal(report.denied, 1);
  assert.equal(report.counts.MISSING_ADMINS, 1);
  assert.equal(report.counts.OK, 1);
  assert.match(text, /MISSING_ADMINS: 1/);
  assert.match(text, new RegExp(shortUidHash(uid)));
  assert.ok(!text.includes(uid));
  assert.ok(!text.includes("example.invalid"));
});

test("hashed uid hides the raw value but is deterministic", () => {
  const hash = shortUidHash("some-uid");
  assert.match(hash, /^[0-9a-f]{8}$/);
  assert.equal(hash, shortUidHash("some-uid"));
  assert.notEqual(hash, shortUidHash("some-uid-2"));
});
