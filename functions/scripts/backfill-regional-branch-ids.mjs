// Backfill for the regional_manager branch scope (DRY-RUN BY DEFAULT).
//
// WHY: the Firestore rules scope a regional manager by `admins/{uid}.branchIds`
// (`regionalOrderRead`), but provisioning used to copy a CLIENT list into that
// field. The partner UI hardcoded `['branch_surat_01']` and hid the branch
// picker, so the registry scope and the assigned cities disagreed and regional
// reads were denied or incomplete. Provisioning now derives the branch list
// from `cityIds` (functions/src/modules/auth/regionalScope.ts); this script
// repairs the rows written before that change.
//
// WHAT IT READS: every `admins` doc, filtered to `role == 'regional_manager'`,
// and every `branches` doc (id + `city`). For each manager it computes the
// branch ids its `cityIds` map to and reports whether the stored `branchIds`
// match.
//
// WHAT IT WRITES: nothing, unless `--apply`. With `--apply` it rewrites
// `admins/{uid}.branchIds` and the Auth custom claims' `branchIds` to the
// derived set. The `users/{uid}` mirror is reported as drift only — the rules
// never read it, and this lane keeps the blast radius to the two documents the
// rules and the token actually use.
//
// TOKENS: existing ID tokens still carry the OLD `branchIds` until they refresh
// (the rules use that list only as a convenience for `isStaffBranch`). This
// script does not revoke refresh tokens — that would sign every regional
// manager out — so a narrowing takes effect for client-side convenience checks
// within the token lifetime. The registry (and therefore every regional read)
// is correct immediately.
//
// Usage (from functions/, Admin SDK resolves from functions/node_modules):
//   node scripts/backfill-regional-branch-ids.mjs --help
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 \
//     node scripts/backfill-regional-branch-ids.mjs --project demo-test
//   node scripts/backfill-regional-branch-ids.mjs --project burgonomics-7faa8
//   node scripts/backfill-regional-branch-ids.mjs --project burgonomics-7faa8 --apply
//   node scripts/backfill-regional-branch-ids.mjs --project burgonomics-prod \
//     --apply --i-know-this-is-prod
//
// Credentials: Application Default Credentials only (`gcloud auth
// application-default login`, `GOOGLE_APPLICATION_CREDENTIALS`, or the
// emulator). Nothing is embedded here; `--apply` additionally requires an
// explicit `--project` and refuses `burgonomics-prod` without
// `--i-know-this-is-prod`. Output is aggregate only: no uid, email or name is
// ever printed.

/** Mirrors CITY_QUERY_CHUNK_SIZE in src/modules/auth/regionalScope.ts. */
export const CITY_QUERY_CHUNK_SIZE = 10;

/** Trimmed, non-empty, de-duplicated strings, first-seen order preserved. */
export function normalizeCityIds(values) {
  const seen = new Set();
  const normalized = [];
  if (!Array.isArray(values)) return normalized;
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

/** Splits values into consecutive chunks of at most `size`. */
export function chunkValues(values, size) {
  if (size <= 0) throw new Error("chunkValues requires a positive chunk size");
  const chunks = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

/**
 * Pure: the branch ids located in any of `cityIds`.
 *
 * Same semantics as the server resolver (branchIdsForCities): exact city match
 * after trimming, de-duplicated, sorted so the plan is stable across runs.
 * `branchRows` is `[{ id, city }]`.
 */
export function branchIdsForCities(branchRows, cityIds) {
  const wanted = new Set(normalizeCityIds(cityIds));
  if (wanted.size === 0) return [];
  const ids = new Set();
  for (const row of Array.isArray(branchRows) ? branchRows : []) {
    if (!row || typeof row.id !== "string" || !row.id) continue;
    if (typeof row.city !== "string") continue;
    if (wanted.has(row.city.trim())) ids.add(row.id);
  }
  return Array.from(ids).sort();
}

/**
 * Pure: compares one regional manager's stored scope with the derived scope.
 *
 * Returns `{ index, cityIds, currentBranchIds, expectedBranchIds, toAdd,
 * toRemove, matches }`. `index` is a positional label the caller supplies so
 * the report can name a row without printing its uid.
 */
export function planRegionalBranchScope({ index, admin, branchRows }) {
  const data = admin && typeof admin === "object" ? admin : {};
  const cityIds = normalizeCityIds(data.cityIds);
  const currentBranchIds = normalizeCityIds(data.branchIds);
  const expectedBranchIds = branchIdsForCities(branchRows, cityIds);
  const current = new Set(currentBranchIds);
  const expected = new Set(expectedBranchIds);
  const toAdd = expectedBranchIds.filter((id) => !current.has(id));
  const toRemove = currentBranchIds.filter((id) => !expected.has(id));
  return {
    index,
    cityIds,
    currentBranchIds,
    expectedBranchIds,
    toAdd,
    toRemove,
    matches: toAdd.length === 0 && toRemove.length === 0,
  };
}

/** Pure: rolls per-manager plans into the run's aggregate counts. */
export function summarizeRegionalBranchScopePlans(plans) {
  const summary = {
    regionalManagers: 0,
    withCityIds: 0,
    withoutCityIds: 0,
    inSync: 0,
    mismatched: 0,
    toAddBranchLinks: 0,
    toRemoveBranchLinks: 0,
  };
  for (const plan of plans) {
    summary.regionalManagers += 1;
    if (plan.cityIds.length > 0) summary.withCityIds += 1;
    else summary.withoutCityIds += 1;
    if (plan.matches) summary.inSync += 1;
    else summary.mismatched += 1;
    summary.toAddBranchLinks += plan.toAdd.length;
    summary.toRemoveBranchLinks += plan.toRemove.length;
  }
  return summary;
}

/**
 * Pure: compares a stored claim list with the derived one. Used for the
 * `--apply` write decision and for the read-only drift count, so a run always
 * says whether the two documents the rules/token use agree.
 */
export function claimsMatchDerivedScope(storedClaims, expectedBranchIds) {
  const stored = Array.isArray(storedClaims?.branchIds)
    ? Array.from(new Set(storedClaims.branchIds.filter((id) => typeof id === "string"))).sort()
    : [];
  const expected = Array.from(new Set(expectedBranchIds)).sort();
  return stored.length === expected.length && stored.every((id, i) => id === expected[i]);
}

function printHelp() {
  console.log(`backfill-regional-branch-ids.mjs — regional_manager branch scope repair (dry-run default)

Derives each regional manager's branch list from admins/{uid}.cityIds by
looking up branches/{branchId}.city, then compares it with the stored
admins/{uid}.branchIds (the field the Firestore rules gate regional reads on).

  --help                  this text
  --project <id>          Firestore project (or set GOOGLE_CLOUD_PROJECT)
  --apply                 WRITE the derived branchIds to admins/{uid} and to the
                          Auth custom claims. Without it, only the report prints.
  --no-claims             skip the Auth claims comparison (registry report only)
  --i-know-this-is-prod   required together with --apply on burgonomics-prod

The resolved project (--project, else GOOGLE_CLOUD_PROJECT) is ALWAYS bound to
the Admin SDK and printed as the first output line; live mode refuses to run
with no project rather than using an ambient default.

Output is aggregate: counts only, never a uid or an email. Existing ID tokens
keep their old branchIds until they refresh; refresh tokens are NOT revoked.

Emulator dry-run (no credentials, no writes unless --apply):
  FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/backfill-regional-branch-ids.mjs --project demo-test`);
}

function parseArgs(argv) {
  const args = { project: "", apply: false, help: false, prodAck: false, claims: true };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--apply") args.apply = true;
    else if (token === "--no-claims") args.claims = false;
    else if (token === "--i-know-this-is-prod") args.prodAck = true;
    else if (token === "--project") args.project = String(argv[(i += 1)] || "");
    else if (token.startsWith("--project=")) args.project = token.slice("--project=".length);
    else throw new Error(`unknown argument: ${token} (see --help)`);
  }
  if (!args.project) args.project = String(process.env.GOOGLE_CLOUD_PROJECT || "").trim();
  return args;
}

/**
 * Pure: resolves which project this run talks to, and refuses unsafe combos.
 * The `--project` value must ALWAYS bind the Admin SDK; live mode never uses an
 * implicit default.
 */
export function resolveRuntimeConfig({ project, apply, prodAck, emulatorHost }) {
  const usingEmulator = Boolean(emulatorHost);
  const resolvedProject = String(project || "").trim() || (usingEmulator ? "demo-test" : "");
  if (!resolvedProject) {
    throw new Error(
      "Refusing: no project resolved — pass --project <id> or set GOOGLE_CLOUD_PROJECT (live mode never uses an implicit default)."
    );
  }
  if (apply && !usingEmulator && resolvedProject === "burgonomics-prod" && !prodAck) {
    throw new Error("Refusing: --apply on burgonomics-prod needs --i-know-this-is-prod.");
  }
  return { resolvedProject, usingEmulator };
}

/**
 * Binds the Admin SDK to the RESOLVED project (never `undefined`, never the ADC
 * ambient default), or refuses when the SDK is already bound elsewhere. Takes
 * the admin module as a parameter so tests can hand a fake instead of
 * credentialed SDK state.
 */
export function initDb(admin, resolvedProject) {
  if (!admin || typeof admin.initializeApp !== "function" || !Array.isArray(admin.apps)) {
    throw new Error("Refusing: firebase-admin module is unavailable.");
  }
  if (admin.apps.length === 0) {
    admin.initializeApp({ projectId: resolvedProject });
  } else {
    const bound = admin.apps[0] && admin.apps[0].options && admin.apps[0].options.projectId;
    if (bound && bound !== resolvedProject) {
      throw new Error(
        `Refusing: Admin SDK already bound to project ${bound}, but this run targets ${resolvedProject}.`
      );
    }
  }
  return admin.firestore();
}

/** Paginated scan of `admins`, filtered to regional managers. */
async function scanRegionalManagers(db, admin) {
  const rows = [];
  let scanned = 0;
  let cursor = null;
  for (;;) {
    let query = db.collection("admins").orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = snap.docs || [];
    if (docs.length === 0) break;
    for (const doc of docs) {
      scanned += 1;
      const data = doc.data() || {};
      if (data.role === "regional_manager") rows.push({ uid: doc.id, data });
    }
    if (docs.length < 300) break;
    cursor = docs[docs.length - 1];
  }
  return { rows, scanned };
}

/** Paginated scan of `branches` into `[{ id, city }]`. */
async function scanBranchCities(db, admin) {
  const rows = [];
  let cursor = null;
  for (;;) {
    let query = db.collection("branches").orderBy(admin.firestore.FieldPath.documentId()).limit(300);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = snap.docs || [];
    if (docs.length === 0) break;
    for (const doc of docs) {
      const data = doc.data() || {};
      rows.push({ id: doc.id, city: typeof data.city === "string" ? data.city : undefined });
    }
    if (docs.length < 300) break;
    cursor = docs[docs.length - 1];
  }
  return rows;
}

/**
 * The run itself, with its dependencies injected so tests can drive it against
 * an in-memory Firestore/Auth double. Returns the aggregate report it printed.
 */
export async function runRegionalBackfill({ db, admin, project, apply, claims = true, log = console.log }) {
  // An apply always has to touch the claims too: writing only the registry
  // would leave a token that disagrees with the rules' source of truth.
  if (apply && !claims) {
    throw new Error("Refusing: --apply also rewrites the Auth claims; drop --no-claims.");
  }
  const [managerScan, branchRows] = await Promise.all([
    scanRegionalManagers(db, admin),
    scanBranchCities(db, admin),
  ]);
  const managers = managerScan.rows;

  const plans = managers.map((manager, position) =>
    planRegionalBranchScope({
      index: position + 1,
      admin: manager.data,
      branchRows,
    })
  );
  const summary = summarizeRegionalBranchScopePlans(plans);

  log(`admins scanned: ${managerScan.scanned} | branches indexed: ${branchRows.length}`);

  for (const plan of plans) {
    if (plan.matches) continue;
    // Positional label only: the report must never carry a uid.
    log(
      `MISMATCH admin #${plan.index}: cities=${JSON.stringify(plan.cityIds)} ` +
        `stored=${JSON.stringify(plan.currentBranchIds)} ` +
        `derived=${JSON.stringify(plan.expectedBranchIds)} ` +
        `add=${plan.toAdd.length} remove=${plan.toRemove.length}`
    );
    if (plan.expectedBranchIds.length === 0 && plan.currentBranchIds.length > 0) {
      log(
        `  NOTE admin #${plan.index}: cityIds map to no branch — the derived scope is empty (fail closed).`
      );
    }
  }

  // Auth claims are compared (and written on --apply) only when the caller did
  // not opt out. A claims read is a read; nothing is minted in plan mode.
  const claimsReport = { claimsChecked: 0, claimsMismatched: 0, claimsUnreadable: 0 };
  const authApi = claims ? admin.auth() : null;

  for (let position = 0; authApi && position < plans.length; position += 1) {
    const plan = plans[position];
    const uid = managers[position].uid;
    let user;
    try {
      user = await authApi.getUser(uid);
    } catch {
      claimsReport.claimsUnreadable += 1;
      continue;
    }
    claimsReport.claimsChecked += 1;
    if (!claimsMatchDerivedScope(user && user.customClaims, plan.expectedBranchIds)) {
      claimsReport.claimsMismatched += 1;
      log(`CLAIMS DRIFT admin #${plan.index}: expected=${JSON.stringify(plan.expectedBranchIds)}`);
    }
  }

  const report = {
    mode: apply ? "apply" : "plan",
    project,
    adminsScanned: managerScan.scanned,
    ...summary,
    ...claimsReport,
  };
  log(JSON.stringify(report));

  if (!apply) return { ...report, adminsWritten: 0, claimsWritten: 0, failed: 0 };

  const FieldValue = admin.firestore.FieldValue;
  let adminsWritten = 0;
  let claimsWritten = 0;
  let failed = 0;

  for (let position = 0; position < plans.length; position += 1) {
    const plan = plans[position];
    const uid = managers[position].uid;
    try {
      if (!plan.matches) {
        await db
          .collection("admins")
          .doc(uid)
          .set(
            {
              branchIds: plan.expectedBranchIds,
              claimsUpdatedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        adminsWritten += 1;
      }
      const user = await authApi.getUser(uid);
      const existing = (user && user.customClaims) || {};
      if (!claimsMatchDerivedScope(existing, plan.expectedBranchIds)) {
        await authApi.setCustomUserClaims(uid, { ...existing, branchIds: plan.expectedBranchIds });
        claimsWritten += 1;
      }
    } catch (err) {
      failed += 1;
      console.error(
        `FAILED admin #${plan.index}: ${String((err && err.message) || err).slice(0, 200)}`
      );
    }
  }

  const applied = { ...report, mode: "apply", adminsWritten, claimsWritten, failed };
  log(JSON.stringify(applied));
  if (claimsWritten > 0) {
    log(
      "NOTE: existing ID tokens keep the old branchIds until they refresh (no refresh tokens were revoked)."
    );
  }
  return applied;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const { resolvedProject, usingEmulator } = resolveRuntimeConfig({
    project: args.project,
    apply: args.apply,
    prodAck: args.prodAck,
    emulatorHost: process.env.FIRESTORE_EMULATOR_HOST,
  });

  const { default: admin } = await import("firebase-admin");
  const db = initDb(admin, resolvedProject);

  console.log(
    `Target: project=${resolvedProject} admins(role=regional_manager) <- branches.city ` +
      `(mode=${args.apply ? "apply" : "plan"}${usingEmulator ? `, emulator=${process.env.FIRESTORE_EMULATOR_HOST}` : ", live"})`
  );

  await runRegionalBackfill({
    db,
    admin,
    project: resolvedProject,
    apply: args.apply,
    claims: args.claims,
  });
}

const invokedDirectly =
  process.argv[1] &&
  process.argv[1].replace(/\\/g, "/").endsWith("backfill-regional-branch-ids.mjs");
if (invokedDirectly) {
  main().catch((err) => {
    console.error(String((err && err.message) || err));
    process.exitCode = 1;
  });
}
