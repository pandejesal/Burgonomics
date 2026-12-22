import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AuditInputError,
  STAFF_ROLES,
  adcCredentialKind,
  adcToken,
  adcTokenInvocation,
  audit,
  authHeaders,
  buildReport,
  classify,
  isMainEntry,
  parseArgs,
  parseClaims,
  shortUidHash,
} from "./audit-staff-rule-access.mjs";

test("main-entry guard survives symlink, separator and Windows case spelling", () => {
  assert.equal(isMainEntry("/repo/scripts/audit-staff-rule-access.mjs"), true);
  assert.equal(isMainEntry("C:\\Users\\DELL\\Desktop\\Burgonomics\\scripts\\audit-staff-rule-access.mjs"), true);
  assert.equal(isMainEntry("C:\\USERS\\DELL\\BURGONOMICS\\SCRIPTS\\AUDIT-STAFF-RULE-ACCESS.MJS"), true);
  assert.equal(isMainEntry("/private/tmp/link/audit-staff-rule-access.mjs"), true);
  assert.equal(isMainEntry("/repo/scripts/production-rollout.mjs"), false);
  assert.equal(isMainEntry(undefined), false);
});

test("auth headers send x-goog-user-project only for user ADC", () => {
  const user = authHeaders("tok", "burgonomics-prod", "authorized_user");
  assert.equal(user["x-goog-user-project"], "burgonomics-prod");
  assert.equal(user.Authorization, "Bearer tok");
  const service = authHeaders("tok", "burgonomics-prod", "service_account");
  assert.equal(service["x-goog-user-project"], undefined);
  assert.equal(service.Authorization, "Bearer tok");
  assert.equal(service.Accept, "application/json");
});

test("ADC credential kind reads the file type and fails closed without one", () => {
  const read = (body) => () => body;
  assert.equal(adcCredentialKind({}, read("not json")), "authorized_user");
  assert.equal(
    adcCredentialKind(
      { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json" },
      read(JSON.stringify({ type: "service_account" })),
    ),
    "service_account",
  );
  assert.equal(
    adcCredentialKind(
      { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/user.json" },
      read(JSON.stringify({ type: "authorized_user" })),
    ),
    "authorized_user",
  );
  assert.equal(
    adcCredentialKind(
      { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/missing.json" },
      () => {
        throw new Error("ENOENT");
      },
    ),
    "service_account",
  );
});

test("ADC token command uses cmd.exe only on Windows and direct gcloud on POSIX", () => {
  const posix = adcTokenInvocation("linux", {});
  assert.equal(posix.command, "gcloud");
  assert.deepEqual(posix.args, ["auth", "application-default", "print-access-token"]);
  const mac = adcTokenInvocation("darwin", { ComSpec: "C:\\Windows\\system32\\cmd.exe" });
  assert.equal(mac.command, "gcloud");
  const windows = adcTokenInvocation("win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" });
  assert.equal(windows.command, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(windows.args, ["/d", "/s", "/c", "gcloud auth application-default print-access-token"]);
  const fallback = adcTokenInvocation("win32", {});
  assert.equal(fallback.command, "cmd.exe");
});

test("ADC token reads the last non-empty line and never hangs on a missing CLI", () => {
  let seen;
  const exec = (command, args, options) => {
    seen = { command, args, options };
    return "notice\nunit-token\n";
  };
  assert.equal(adcToken(exec, "linux", {}), "unit-token");
  assert.equal(seen.command, "gcloud");
  assert.throws(() => adcToken(() => { throw new Error("ENOENT"); }, "linux", {}), AuditInputError);
  assert.throws(() => adcToken(() => "two words\n", "linux", {}), AuditInputError);
});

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

/**
 * W7-R7-F11: the audit script hard-codes the staff role list ("keep in sync with
 * staffRoles()/brandRoles() in firestore.rules") and nothing proved it stayed in
 * sync. A role added to the rules but not here would silently mis-classify a real
 * operator as ROLE_MISMATCH, and a role dropped here would hide a denial.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function rolesFromRules(text, name) {
  const match = new RegExp(`function\\s+${name}\\(\\)\\s*\\{([\\s\\S]*?)\\}`).exec(text);
  assert.ok(match, `${name}() not found in firestore.rules`);
  return [...match[1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((role) => role[1]);
}

test("STAFF_ROLES is exactly staffRoles() in firestore.rules", () => {
  const rules = readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
  assert.deepEqual([...STAFF_ROLES], rolesFromRules(rules, "staffRoles"));
  assert.deepEqual(rolesFromRules(rules, "brandRoles"), ["brand_owner", "developer"]);
  for (const role of rolesFromRules(rules, "brandRoles")) {
    assert.ok(STAFF_ROLES.includes(role), `${role} must be a staff role`);
  }
});

test("REGRESSION: editing either side of the staff role list fails parity", () => {
  const rules = readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
  // A role added to the rules only.
  const extraRole = rules.replace(
    /function\s+staffRoles\(\)\s*\{[\s\S]*?\}/,
    "function staffRoles() { return ['brand_owner', 'developer', 'support', 'regional_manager', 'branch_owner', 'branch_staff', 'auditor']; }",
  );
  assert.notDeepEqual([...STAFF_ROLES], rolesFromRules(extraRole, "staffRoles"));
  // A role removed from the script only.
  const narrowed = STAFF_ROLES.filter((role) => role !== "branch_staff");
  assert.notDeepEqual([...narrowed], rolesFromRules(rules, "staffRoles"));
});

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  };
}

const notFoundBody = { error: { code: 404, status: "NOT_FOUND" } };

test("REGRESSION: a 404 NOT_FOUND from the auth user list fails the audit instead of reporting 0 users", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/accounts:batchGet")) return jsonResponse(404, notFoundBody);
    return jsonResponse(200, { documents: [] });
  };
  try {
    await assert.rejects(
      () => audit("nonexistent-proj", "tok", "service_account"),
      /read failed: auth accounts:batchGet.*HTTP 404/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(calls.some((url) => url.includes("/accounts:batchGet")));
});

test("REGRESSION: a 404 NOT_FOUND from the admins collection list fails the audit instead of reporting 0 admins", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/accounts:batchGet")) return jsonResponse(200, { users: [] });
    if (String(url).includes("/admins?")) return jsonResponse(404, notFoundBody);
    return jsonResponse(404, notFoundBody);
  };
  try {
    await assert.rejects(
      () => audit("nonexistent-proj", "tok", "service_account"),
      /read failed: firestore admins list.*HTTP 404/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.ok(calls.some((url) => url.includes("/admins?")));
});

test("the single-document users/{uid} active read still treats 404 NOT_FOUND as a missing profile", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const text = String(url);
    if (text.includes("/accounts:batchGet")) {
      return jsonResponse(200, {
        users: [{ localId: "uid-1", customAttributes: JSON.stringify({ role: "developer" }) }],
      });
    }
    if (text.includes("/admins?")) {
      return jsonResponse(200, {
        documents: [
          {
            name: "projects/nonexistent-proj/databases/(default)/documents/admins/uid-1",
            fields: { role: { stringValue: "developer" } },
          },
        ],
      });
    }
    if (text.includes("/users/uid-1")) return jsonResponse(404, notFoundBody);
    throw new Error(`unexpected fetch ${text}`);
  };
  try {
    const result = await audit("nonexistent-proj", "tok", "service_account");
    assert.equal(result.totals.authUsers, 1);
    assert.equal(result.totals.adminsDocs, 1);
    assert.equal(result.totals.profilesChecked, 1);
    assert.equal(result.counts.INACTIVE_OR_MISSING_USERS, 1);
    assert.equal(result.denied, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the single-document users/{uid} read still rejects a non-NOT_FOUND 404", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const text = String(url);
    if (text.includes("/accounts:batchGet")) {
      return jsonResponse(200, {
        users: [{ localId: "uid-1", customAttributes: JSON.stringify({ role: "developer" }) }],
      });
    }
    if (text.includes("/admins?")) {
      return jsonResponse(200, {
        documents: [
          {
            name: "projects/nonexistent-proj/databases/(default)/documents/admins/uid-1",
            fields: { role: { stringValue: "developer" } },
          },
        ],
      });
    }
    if (text.includes("/users/uid-1")) {
      return jsonResponse(404, { error: { code: 404, status: "PERMISSION_DENIED" } });
    }
    throw new Error(`unexpected fetch ${text}`);
  };
  try {
    await assert.rejects(
      () => audit("nonexistent-proj", "tok", "service_account"),
      /read failed: firestore users\/\{uid\} active.*HTTP 404/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
