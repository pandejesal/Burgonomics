import type { Express, Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../../core/middleware";
import { resolveStoreWrite, ResolveStoreWriteError } from "./resolveStoreWrite";

/** Fixed route of the server-owned closed-outlet writer contract. */
export const RESOLVE_STORE_WRITE_PATH = "/admin/stores/resolveWrite";

/**
 * HTTP twin of `handleCreateCashOrder`: the service owns every decision, the
 * route only maps errors to statuses. `req.user` comes from `requireAuth`; the
 * service re-checks strict branch ownership itself and never trusts a claim.
 */
export async function handleResolveStoreWrite(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const body = req.body as { storeId?: unknown; publicDoc?: unknown } | undefined;
    const result = await resolveStoreWrite(
      typeof body?.storeId === "string" ? body.storeId : "",
      body?.publicDoc,
      req.user?.uid ?? ""
    );
    res.status(200).json(result);
  } catch (error: unknown) {
    if (error instanceof ResolveStoreWriteError) {
      res.status(error.statusCode).json({ code: error.code, error: error.message });
      return;
    }
    res.status(500).json({
      code: "STORE_WRITE_UNAVAILABLE",
      error: "Store write is temporarily unavailable.",
    });
  }
}

/**
 * Additive registration helper. Keeping it here means the shared `index.ts`
 * route list needs only one call (`registerResolveStoreWriteRoute(app)`), and
 * this module can be tested without booting the functions app.
 *
 * `requireAuth` is applied HERE, not left to the caller: the handler consumes
 * `req.user.uid`, so an unauthenticated request must never reach the service.
 * The extra uid guard makes the 403 explicit even if an auth layer is later
 * mis-registered; the service independently re-checks role + branch.
 */
export function registerResolveStoreWriteRoute(app: Express): void {
  app.post(RESOLVE_STORE_WRITE_PATH, requireAuth, (req, res) => {
    const authed = req as AuthenticatedRequest;
    if (!authed.user?.uid) {
      res.status(403).json({ code: "FORBIDDEN", error: "Forbidden: authentication required." });
      return;
    }
    void handleResolveStoreWrite(authed, res);
  });
}
