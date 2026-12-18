import type { Response } from "express";
import { isAccountActive, type AuthenticatedRequest } from "../../core/middleware";
import { SettlementError } from "./settlementService";
import { db } from "../../core/firebase";

/**
 * HTTP mapping for the settlement routes. Kept separate from `index.ts` so the
 * status/code contract can be unit-tested without booting the whole app, and so
 * the route list changes stay to a few lines.
 */
export function settlementErrorResponse(err: any): {
  status: number;
  body: Record<string, any>;
} {
  if (err instanceof SettlementError) {
    return {
      status: err.statusCode,
      body: { code: err.code, error: err.message },
    };
  }
  // Anything unexpected is a server fault; never leak the message.
  return {
    status: 500,
    body: { error: "Settlement request failed" },
  };
}

/** Sends a CSV body the browser can save as a file. */
export function sendCsvDownload(res: Response, filename: string, csv: string): void {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/"/g, "")}"`);
  res.setHeader("Cache-Control", "no-store, private");
  res.status(200).send(csv);
}

/** The verified caller shape the settlement service expects. */
export async function settlementCaller(user: AuthenticatedRequest["user"]): Promise<{
  uid: string;
  role?: string;
  email?: string | null;
  branchIds?: string[];
} | null> {
  if (!user?.uid) return null;
  // F06: `users/{uid}.active` is the ONLY authoritative activation state.
  // This function used to read `admins/{uid}.active` / `.suspended`, fields no
  // code path ever writes, so a suspended branch owner who signed in again
  // could still dump their branch statements. Fail closed: an unreadable or
  // inactive profile grants nothing, whatever the token claims say.
  if (!(await isAccountActive(user.uid))) return null;
  const token = user as any;
  // W8-R5-F4: an unreadable registry is NOT "no role" only by accident — it
  // used to throw out of the route as a 500, i.e. an unauthenticated-looking
  // server fault instead of a denial. Read it defensively: a datastore fault
  // denies the role (the caller below carries no role → 403), exactly like a
  // missing registry row.
  let staff: any = null;
  try {
    const snap = await db.collection("admins").doc(user.uid).get();
    staff = typeof snap?.data === "function" ? snap.data() : null;
  } catch {
    console.warn(
      "[settlements] admin registry read failed — refusing the settlement role (fail closed)"
    );
    staff = null;
  }
  // §9: the registry is the AUTHORITY for role/scope, the token is only an
  // identity. A demoted owner loses generate/mark-paid/resolve immediately
  // instead of when its token refreshes, and a stale brand claim cannot grant a
  // role the registry removed. A missing registry row grants no role.
  const role = staff?.role;
  const held = Array.isArray(staff?.branchIds)
    ? staff.branchIds
    : typeof staff?.branchId === "string"
      ? [staff.branchId]
      : [];
  return {
    uid: user.uid,
    role: typeof role === "string" ? role : undefined,
    email: typeof token.email === "string" ? token.email : null,
    branchIds: held.filter((b: unknown): b is string => typeof b === "string" && !!b),
  };
}
