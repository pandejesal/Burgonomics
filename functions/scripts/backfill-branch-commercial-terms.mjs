// STEP 1 backfill for the commercial-terms migration (DRY-RUN BY DEFAULT).
//
// Copies the money knobs (`settlementFee`, `monthlyFee`, `royaltyPercentage`,
// `brandRoyaltyPercent`) from each `branches/*` doc into
// `branch_secrets/{branchId}` (brand-only rules) with `{ merge: true }`.
// It NEVER overwrites a secrets value that is already set (non-null), and it
// NEVER deletes anything from `branches/*` (step 3 owns the removal).
//
// The server dual-reads from step 1 on, so running this twice -- or running
// PLAN forever -- changes nothing. PLAN output is the audit trail.
//
// Usage (from functions/, Admin SDK resolves from functions/node_modules):
//   node scripts/backfill-branch-commercial-terms.mjs --help
//   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 \
//     node scripts/backfill-branch-commercial-terms.mjs --project demo-test
//   node scripts/backfill-branch-commercial-terms.mjs --project burgonomics-7faa8 --apply
//
// Credentials: Application Default Credentials only (`gcloud auth
// application-default login`, `GOOGLE_APPLICATION_CREDENTIALS`, or the
// emulator). Nothing is embedded here; `--apply` additionally requires an
// explicit `--project` and refuses `burgonomics-prod` without
// `--i-know-this-is-prod`.

export const COMMERCIAL_FIELDS = [
  "settlementFee",
  "monthlyFee",
  "royaltyPercentage",
  "brandRoyaltyPercent",
];

/** Same "configured" semantics as the server dual-read: 0 counts, "" does not. */
export function isPresentCommercialValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  return true;
}

/**
 * Pure: decides what one branch needs. No I/O, so the plan is the same on
 * every run until the data changes (idempotent).
 *
 * Returns `{ branchId, action, copies, kept, absent }`:
 * - `copies`: branch values missing (null/absent) in secrets -> written on --apply.
 * - `kept`: secrets values already set -> NEVER overwritten, even if different.
 * - `absent`: fields neither doc configures -> nothing to do.
 * - `action` is "copy" when `copies` is non-empty, else "skip".
 */
export function planBranchCommercialTerms(branchId, branchData, secretsData) {
  const copies = {};
  const kept = {};
  const absent = [];
  const branch = branchData && typeof branchData === "object" ? branchData : {};
  const secrets = secretsData && typeof secretsData === "object" ? secretsData : {};

  for (const field of COMMERCIAL_FIELDS) {
    if (isPresentCommercialValue(secrets[field])) {
      kept[field] = secrets[field];
    } else if (isPresentCommercialValue(branch[field])) {
      copies[field] = branch[field];
    } else {
      absent.push(field);
    }
  }

  return {
    branchId,
    action: Object.keys(copies).length > 0 ? "copy" : "skip",
    copies,
    kept,
    absent,
  };
}

/** Pure: rolls per-branch plans into run totals. */
export function summarizeCommercialPlans(plans) {
  const summary = { scanned: 0, toCopy: 0, skipped: 0, fields: {} };
  for (const field of COMMERCIAL_FIELDS) summary.fields[field] = 0;
  for (const plan of plans) {
    summary.scanned += 1;
    if (plan.action === "copy") {
      summary.toCopy += 1;
      for (const field of Object.keys(plan.copies)) summary.fields[field] += 1;
    } else {
      summary.skipped += 1;
    }
  }
  return summary;
}

function printHelp() {
  console.log(`backfill-branch-commercial-terms.mjs — STEP 1 commercial-terms backfill (dry-run default)

Copies ${COMMERCIAL_FIELDS.join(", ")} from branches/* into branch_secrets/{branchId}
(merge; never overwrites a set secret value; never deletes from branches).

  --help                  this text
  --project <id>          Firestore project (or set GOOGLE_CLOUD_PROJECT)
  --branch <id>           limit the run to one branch
  --apply                 WRITE the copies; without it, only the plan prints
  --i-know-this-is-prod   required together with --apply on burgonomics-prod

The resolved project (--project, else GOOGLE_CLOUD_PROJECT) is ALWAYS bound
to the Admin SDK and printed as the first output line; live mode refuses to
run with no project rather than using an ambient default.

Emulator dry-run (no credentials, no writes unless --apply):
  FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/backfill-branch-commercial-terms.mjs --project demo-test`);
}

function parseArgs(argv) {
  const args = { project: "", branch: "", apply: false, help: false, prodAck: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") args.help = true;
    else if (token === "--apply") args.apply = true;
    else if (token === "--i-know-this-is-prod") args.prodAck = true;
    else if (token === "--project") args.project = String(argv[(i += 1)] || "");
    else if (token.startsWith("--project=")) args.project = token.slice("--project=".length);
    else if (token === "--branch") args.branch = String(argv[(i += 1)] || "");
    else if (token.startsWith("--branch=")) args.branch = token.slice("--branch=".length);
    else throw new Error(`unknown argument: ${token} (see --help)`);
  }
  if (!args.project) args.project = String(process.env.GOOGLE_CLOUD_PROJECT || "").trim();
  return args;
}

/**
 * Pure: resolves which project this run talks to, and refuses unsafe combos.
 * Exported so tests pin it: the `--project` value must ALWAYS bind the Admin
 * SDK (a prior version ignored it in live mode and read the ADC default
 * project instead — a wrong-project migration hiding behind a right-project
 * guard). Live mode never uses an implicit default.
 */
export function resolveRuntimeConfig({ project, apply, prodAck, emulatorHost }) {
  const usingEmulator = Boolean(emulatorHost);
  const resolvedProject =
    String(project || "").trim() || (usingEmulator ? "demo-test" : "");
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
 * Binds the Admin SDK to the RESOLVED project (never `undefined`, never the
 * ADC ambient default), or refuses when the SDK is already bound to a
 * different project. Takes the admin module as a parameter so tests can pass
 * a fake instead of credentialed SDK state.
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
    `Target: project=${resolvedProject} ` +
      `branches/* -> branch_secrets/* ` +
      `(mode=${args.apply ? "apply" : "plan"}${usingEmulator ? `, emulator=${process.env.FIRESTORE_EMULATOR_HOST}` : ", live"}))`
  );

  // Paginated branch scan (outlet counts are small; one secrets get each).
  const plans = [];
  if (args.branch) {
    const branchSnap = await db.collection("branches").doc(args.branch).get();
    if (!branchSnap.exists) throw new Error(`No such branch: ${args.branch}`);
    const secretsSnap = await db.collection("branch_secrets").doc(args.branch).get();
    plans.push(
      planBranchCommercialTerms(
        args.branch,
        branchSnap.data() || {},
        secretsSnap.exists ? secretsSnap.data() || {} : null
      )
    );
  } else {
    let cursor = null;
    for (;;) {
      let query = db.collection("branches").orderBy(admin.firestore.FieldPath.documentId()).limit(300);
      if (cursor) query = query.startAfter(cursor);
      const snap = await query.get();
      const docs = snap.docs || [];
      if (docs.length === 0) break;
      for (const doc of docs) {
        const secretsSnap = await db.collection("branch_secrets").doc(doc.id).get();
        plans.push(
          planBranchCommercialTerms(
            doc.id,
            doc.data() || {},
            secretsSnap.exists ? secretsSnap.data() || {} : null
          )
        );
      }
      if (docs.length < 300) break;
      cursor = docs[docs.length - 1];
    }
  }

  const summary = summarizeCommercialPlans(plans);
  for (const plan of plans) {
    if (plan.action === "copy") {
      console.log(`COPY branch_secrets/${plan.branchId}: ${JSON.stringify(plan.copies)}`);
      const keptFields = Object.keys(plan.kept);
      if (keptFields.length > 0) {
        console.log(`  keep (already set, not overwritten): ${JSON.stringify(plan.kept)}`);
      }
    } else {
      const keptFields = Object.keys(plan.kept);
      console.log(
        `SKIP ${plan.branchId}: nothing to copy` +
          (keptFields.length > 0 ? ` (secrets already set: ${keptFields.join(", ")})` : "")
      );
    }
  }
  console.log(
    JSON.stringify({ mode: args.apply ? "apply" : "plan", project: resolvedProject, ...summary })
  );

  if (!args.apply) return;

  let written = 0;
  for (const plan of plans) {
    if (plan.action !== "copy") continue;
    await db
      .collection("branch_secrets")
      .doc(plan.branchId)
      .set(
        {
          ...plan.copies,
          branchId: plan.branchId,
          commercialTermsMigratedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    written += 1;
  }
  console.log(JSON.stringify({ mode: "apply", project: resolvedProject, written, ...summary }));
}

const invokedDirectly =
  process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("backfill-branch-commercial-terms.mjs");
if (invokedDirectly) {
  main().catch((err) => {
    console.error(String((err && err.message) || err));
    process.exitCode = 1;
  });
}
