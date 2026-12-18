/**
 * ONE-OFF, REVIEWED ops tool — NOT deployed, NOT run by this change.
 *
 * Seeds the FIRST brand owner into a project whose `admins` collection is
 * empty. `requireRole` (functions/src/core/middleware.ts) treats `admins/{uid}`
 * as the sole role authority and `users/{uid}.active` as the server-owned
 * activation state, so nobody can call `/auth/assignRole` until one registry
 * row exists. This script writes exactly those two documents with the Admin
 * SDK; it NEVER creates, edits or signs in an Auth user — the owner must sign
 * in once in the app first so the Firebase Auth UID is known (Firebase console
 * → Authentication → Users).
 *
 *   PLAN (read-only, DEFAULT):
 *     node scripts/backfill/dist/seedFirstAdmin.js \
 *       --uid <firebaseAuthUid> --email <owner email from secure store> \
 *       --phone "<E.164 owner phone from secure store>" --outlets ./outlets.json [--project burgonomics-prod]
 *
 *   APPLY (writes; both switches required):
 *     SEED_ADMIN_CONFIRM=yes node scripts/backfill/dist/seedFirstAdmin.js \
 *       --uid <firebaseAuthUid> ... --apply [--project burgonomics-prod]
 *
 * Guard rails:
 *  - `--uid` is mandatory (env fallback `SEED_ADMIN_UID`); no Auth user is made.
 *  - dry-run by default; `--apply` ALSO needs `SEED_ADMIN_CONFIRM=yes`.
 *  - ANY existing `admins` document refuses the whole run and reports its
 *    count, unless `--force` is explicit. Target documents are NEVER
 *    overwritten: `batch.create()` fails if `admins/{uid}` or `users/{uid}`
 *    already exists.
 *  - every outlet id is checked against `branches/{id}`; unknown ids are
 *    reported as errors and NO branch is ever created.
 *
 * Document contract (see README-SEED-ADMIN.md for the reader of each field):
 *   admins/{uid}: role, branchIds, active, isBrandAdmin, email, phone,
 *                 createdAt, updatedAt
 *   users/{uid}:  role, branchIds, isStaff, isBrandAdmin, active, email,
 *                 phone, createdAt, updatedAt
 */
import { getApps, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import * as fs from "fs";

export const SEED_CONFIRM_ENV = "SEED_ADMIN_CONFIRM";
export const SEED_ROLE = "brand_owner";

export class SeedAdminError extends Error {
  readonly code: string;

  constructor(message: string, code = "SEED_ADMIN_ERROR") {
    super(message);
    this.name = "SeedAdminError";
    this.code = code;
  }
}

export interface SeedAdminCliArgs {
  uid?: string;
  email?: string;
  phone?: string;
  outlets?: string;
  project?: string;
  apply: boolean;
  force: boolean;
}

export interface SeedAdminOptions {
  readonly uid: string;
  readonly email: string;
  readonly phone: string;
  readonly outletsPath: string;
  readonly project: string | null;
  readonly apply: boolean;
  readonly force: boolean;
}

export interface SeedIdentity {
  readonly uid: string;
  readonly email: string;
  readonly phone: string;
  readonly branchIds: readonly string[];
}

export interface SeedDocumentWrite {
  readonly path: string;
  readonly fields: Record<string, unknown>;
}

export interface SeedPlan {
  readonly mode: "plan" | "apply";
  readonly project: string | null;
  readonly uid: string;
  readonly email: string;
  readonly phone: string;
  readonly branchIds: readonly string[];
  readonly validatedBranchIds: readonly string[];
  readonly existingAdminCount: number;
  readonly force: boolean;
  /** Preview in plan mode, the exact payloads in apply mode. */
  readonly writes: readonly SeedDocumentWrite[];
}

export interface SeedResult extends SeedPlan {
  readonly written: number;
}

type ValueFlag = "uid" | "email" | "phone" | "outlets" | "project";

const VALUE_FLAGS = new Set<ValueFlag>(["uid", "email", "phone", "outlets", "project"]);

/** Parses CLI flags only; required-value checks live in resolveSeedAdminOptions. */
export function parseSeedAdminArgs(argv: readonly string[]): SeedAdminCliArgs {
  const args: SeedAdminCliArgs = { apply: false, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--apply" || token === "--force") {
      const key = token === "--apply" ? "apply" : "force";
      if (args[key]) throw new SeedAdminError(`Duplicate ${token} flag`, "USAGE");
      args[key] = true;
      continue;
    }
    if (!token.startsWith("--")) {
      throw new SeedAdminError(`Unexpected argument: ${token}`, "USAGE");
    }
    const rawName = token.slice(2);
    if (!VALUE_FLAGS.has(rawName as ValueFlag)) {
      throw new SeedAdminError(`Unknown flag: --${rawName}`, "USAGE");
    }
    const name = rawName as ValueFlag;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new SeedAdminError(`--${name} needs a value`, "USAGE");
    }
    if (args[name] !== undefined) {
      throw new SeedAdminError(`Duplicate --${name} flag`, "USAGE");
    }
    args[name] = value;
    index += 1;
  }
  return args;
}

function firstPresent(...values: readonly (string | undefined)[]): string | undefined {
  return values.find((value) => typeof value === "string" && value.trim().length > 0);
}

/** E.164 is what the invite path (InviteStaffSchema) accepts. Accept spaces while typing. */
export function normalizePhone(raw: string): string {
  const compact = raw.trim().replace(/[\s()-]/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(compact)) {
    throw new SeedAdminError(
      "Refusing: --phone must be E.164 (+country code, digits only), e.g. '+91 0000000000'",
      "INVALID_PHONE"
    );
  }
  return compact;
}

export function normalizeEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new SeedAdminError("Refusing: --email must be a valid email address", "INVALID_EMAIL");
  }
  return email;
}

function validateUid(uid: string): string {
  const trimmed = uid.trim();
  if (!trimmed) {
    throw new SeedAdminError(
      "Refusing: --uid (existing Firebase Auth UID) is required. The script does NOT create an Auth user; sign in once, then copy the UID from Firebase console → Authentication → Users.",
      "MISSING_UID"
    );
  }
  if (trimmed.length > 128 || trimmed.includes("/") || trimmed === "." || trimmed === "..") {
    throw new SeedAdminError("Refusing: --uid is not a valid Firestore document id", "INVALID_UID");
  }
  return trimmed;
}

export function resolveSeedAdminOptions(
  args: SeedAdminCliArgs,
  env: NodeJS.ProcessEnv
): SeedAdminOptions {
  const outletsPath = firstPresent(args.outlets, env.SEED_ADMIN_OUTLETS);
  if (!outletsPath) {
    throw new SeedAdminError(
      "Refusing: --outlets <path-to-json> is required (a JSON array of branch ids)",
      "MISSING_OUTLETS"
    );
  }
  const emailRaw = firstPresent(args.email, env.SEED_ADMIN_EMAIL);
  if (!emailRaw) {
    throw new SeedAdminError("Refusing: --email is required", "MISSING_EMAIL");
  }
  const phoneRaw = firstPresent(args.phone, env.SEED_ADMIN_PHONE);
  if (!phoneRaw) {
    throw new SeedAdminError("Refusing: --phone is required", "MISSING_PHONE");
  }
  return {
    uid: validateUid(firstPresent(args.uid, env.SEED_ADMIN_UID) ?? ""),
    email: normalizeEmail(emailRaw),
    phone: normalizePhone(phoneRaw),
    outletsPath,
    project: firstPresent(args.project, env.SEED_ADMIN_PROJECT) ?? null,
    apply: args.apply,
    force: args.force,
  };
}

/** Strict shape: an array of branch-id strings. No branch is created here. */
export function parseOutletsFile(path: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch (err) {
    throw new SeedAdminError(
      `Refusing: cannot read --outlets ${path} as JSON: ${err instanceof Error ? err.message : String(err)}`,
      "INVALID_OUTLETS"
    );
  }
  if (!Array.isArray(parsed)) {
    throw new SeedAdminError(
      "Refusing: --outlets must contain a JSON array of branch-id strings",
      "INVALID_OUTLETS"
    );
  }
  const branchIds: string[] = [];
  for (const item of parsed) {
    if (typeof item !== "string" || !item.trim()) {
      throw new SeedAdminError(
        `Refusing: --outlets must contain only non-empty branch-id strings (found ${JSON.stringify(item)})`,
        "INVALID_OUTLETS"
      );
    }
    const branchId = item.trim();
    if (!branchIds.includes(branchId)) branchIds.push(branchId);
  }
  if (branchIds.length === 0) {
    throw new SeedAdminError("Refusing: --outlets array is empty", "INVALID_OUTLETS");
  }
  return branchIds;
}

/** Canonical staff profile + role registry, with only fields a runtime reader uses. */
export function buildSeedDocuments(identity: SeedIdentity): {
  admins: Record<string, unknown>;
  users: Record<string, unknown>;
} {
  const now = FieldValue.serverTimestamp();
  return {
    // readAdminRegistry / requireRole: role + branchIds + active;
    // deliveryHandover.service.ts: isBrandAdmin in the registry fallback.
    admins: {
      role: SEED_ROLE,
      branchIds: [...identity.branchIds],
      active: true,
      isBrandAdmin: true,
      email: identity.email,
      phone: identity.phone,
      createdAt: now,
      updatedAt: now,
    },
    // isAccountActive / staffActive(): active; setUserCustomClaims mirrors the
    // role/scope/flags into users/{uid} for every invited operator.
    users: {
      role: SEED_ROLE,
      branchIds: [...identity.branchIds],
      isStaff: true,
      isBrandAdmin: true,
      active: true,
      email: identity.email,
      phone: identity.phone,
      createdAt: now,
      updatedAt: now,
    },
  };
}

/** Counts registry rows. Admin SDK bypasses Firestore rules. Read-only. */
export async function countAdminRegistry(db: Firestore): Promise<number> {
  const snapshot = await db.collection("admins").get();
  const docs = (snapshot as { docs?: readonly unknown[] } | null)?.docs;
  if (Array.isArray(docs)) return docs.length;
  const size = (snapshot as { size?: unknown } | null)?.size;
  return typeof size === "number" ? size : 0;
}

/** Every requested outlet must already exist; unknown ids are returned, never created. */
export async function findUnknownBranches(
  db: Firestore,
  branchIds: readonly string[]
): Promise<string[]> {
  const results = await Promise.all(
    branchIds.map(async (branchId) => {
      const snapshot = await db.collection("branches").doc(branchId).get();
      return { branchId, exists: Boolean(snapshot?.exists) };
    })
  );
  return results.filter((result) => !result.exists).map((result) => result.branchId);
}

async function assertSafeToSeed(
  db: Firestore,
  identity: SeedIdentity,
  force: boolean
): Promise<number> {
  const adminCount = await countAdminRegistry(db);
  if (adminCount > 0 && !force) {
    throw new SeedAdminError(
      `Refusing: ${adminCount} admins document(s) already exist in this project; pass --force only after reviewing them (existing admins are never overwritten)`,
      "ADMINS_EXIST"
    );
  }
  const unknown = await findUnknownBranches(db, identity.branchIds);
  if (unknown.length > 0) {
    throw new SeedAdminError(
      `Refusing: ${unknown.length} outlet id(s) not found in branches: ${unknown.join(", ")}. Correct the JSON file; this script never creates branches.`,
      "UNKNOWN_OUTLETS"
    );
  }
  return adminCount;
}

function toIdentity(options: SeedAdminOptions, branchIds: readonly string[]): SeedIdentity {
  return {
    uid: options.uid,
    email: options.email,
    phone: options.phone,
    branchIds,
  };
}

/** PLAN: validates everything and returns the exact payloads. NEVER writes. */
export async function planSeedFirstAdmin(
  db: Firestore,
  options: SeedAdminOptions
): Promise<SeedPlan> {
  const branchIds = parseOutletsFile(options.outletsPath);
  const identity = toIdentity(options, branchIds);
  const existingAdminCount = await assertSafeToSeed(db, identity, options.force);
  const documents = buildSeedDocuments(identity);
  return {
    mode: "plan",
    project: options.project,
    uid: options.uid,
    email: options.email,
    phone: options.phone,
    branchIds,
    validatedBranchIds: branchIds,
    existingAdminCount,
    force: options.force,
    writes: [
      { path: `admins/${options.uid}`, fields: documents.admins },
      { path: `users/${options.uid}`, fields: documents.users },
    ],
  };
}

/**
 * APPLY: re-validates against FRESH state (a plan is a snapshot), then writes
 * both documents in one batch. `batch.create` fails if either target exists —
 * an existing admin or profile is never deleted, merged or overwritten.
 */
export async function applySeedFirstAdmin(db: Firestore, plan: SeedPlan): Promise<SeedResult> {
  const identity: SeedIdentity = {
    uid: plan.uid,
    email: plan.email,
    phone: plan.phone,
    branchIds: plan.branchIds,
  };
  const existingAdminCount = await assertSafeToSeed(db, identity, plan.force);
  const adminRef = db.collection("admins").doc(plan.uid);
  const userRef = db.collection("users").doc(plan.uid);
  const targets = await Promise.all([adminRef.get(), userRef.get()]);
  if (targets.some((snapshot) => Boolean(snapshot?.exists))) {
    throw new SeedAdminError(
      `Refusing: admins/${plan.uid} or users/${plan.uid} already exists; this script never overwrites an admin or a staff profile`,
      "TARGET_EXISTS"
    );
  }
  const batch = db.batch();
  batch.create(adminRef, plan.writes[0].fields);
  batch.create(userRef, plan.writes[1].fields);
  await batch.commit();
  return { ...plan, mode: "apply", written: 2, existingAdminCount };
}

/** One entry point used by the CLI and the tests. Plan is always the default. */
export async function runSeedFirstAdmin(
  db: Firestore,
  args: SeedAdminCliArgs,
  env: NodeJS.ProcessEnv
): Promise<SeedResult> {
  const options = resolveSeedAdminOptions(args, env);
  if (options.apply && env[SEED_CONFIRM_ENV] !== "yes") {
    throw new SeedAdminError(
      `Refusing: --apply requires ${SEED_CONFIRM_ENV}=yes (explicit confirmation)`,
      "CONFIRM_REQUIRED"
    );
  }
  const plan = await planSeedFirstAdmin(db, options);
  const result = options.apply
    ? await applySeedFirstAdmin(db, plan)
    : { ...plan, written: 0 };
  // Identity inputs only: no token, credential, password or secret is printed.
  console.log(JSON.stringify(result));
  return result;
}

/** Named app for `--project` so an accidental default-app target cannot be reused. */
export function resolveFirestore(project: string | null): Firestore {
  if (!project) {
    if (getApps().length === 0) initializeApp();
    return getFirestore();
  }
  const appName = `seed-first-admin-${project}`;
  const existing = getApps().find((app) => app.name === appName);
  const app = existing ?? initializeApp({ projectId: project }, appName);
  return getFirestore(app);
}

if (require.main === module) {
  void (async () => {
    const args = parseSeedAdminArgs(process.argv.slice(2));
    // Resolve BEFORE touching Firebase: a missing uid must fail clearly and fast.
    const options = resolveSeedAdminOptions(args, process.env);
    await runSeedFirstAdmin(resolveFirestore(options.project), args, process.env);
  })().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
