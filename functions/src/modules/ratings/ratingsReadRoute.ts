import type { Express, Response } from "express";
import {
  STAFF_ROLES,
  requireAuth,
  requireRole,
  type AuthenticatedRequest,
} from "../../core/middleware";
import { respondRouteError } from "../../core/httpErrors";
import { RatingsReadError, readBranchRatings } from "./ratingsReadService";

/** Fixed route of the partner-facing ratings read. */
export const RATINGS_READ_PATH = "/admin/ratings";

/**
 * HTTP twin of `readBranchRatings`. The service owns every decision (scope,
 * limit, projection); the route only maps errors to statuses.
 *
 * 4xx refusals keep their typed `{ code, error }` body so the partner client
 * can react (pick a branch vs. ask for access). The full code set is:
 * 400 `BRANCH_REQUIRED` (brand admin / multi-branch caller omitted branchId),
 * 400 `INVALID_BRANCH` (repeated `?branchId=` params, or one over 128 chars),
 * 400 `INVALID_LIMIT` (non-integer `?limit=`), 401 `UNAUTHORIZED`, and
 * 403 `BRANCH_FORBIDDEN` (branch outside the caller's assignments). A 5xx is
 * opaque — the real error, including a Firestore missing-index URL, goes to
 * the server log only, never to the caller — and carries `RATINGS_UNAVAILABLE`.
 */
export async function handleReadBranchRatings(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const result = await readBranchRatings({
      caller: req.user,
      branchId: req.query?.branchId,
      limit: req.query?.limit,
    });
    res.status(200).json(result);
  } catch (error: unknown) {
    if (error instanceof RatingsReadError) {
      res.status(error.statusCode).json({ code: error.code, error: error.message });
      return;
    }
    respondRouteError(res, error, 500, {
      scope: "admin/ratings",
      message: "Failed to load branch ratings",
      code: "RATINGS_UNAVAILABLE",
    });
  }
}

/**
 * Additive registration helper, matching the `/admin/stores/resolveWrite`
 * pattern: `index.ts` gains one call, and this module is testable without it.
 *
 * `requireAuth` + `requireRole(STAFF_ROLES)` are applied HERE so an
 * unauthenticated or customer caller is refused before the service reads
 * anything. The suspension gate lives inside `requireRole`, which is the only
 * path that consults `users/{uid}.active`.
 */
export function registerRatingsReadRoute(app: Express): void {
  app.get(RATINGS_READ_PATH, requireAuth, requireRole([...STAFF_ROLES]), (req, res) => {
    void handleReadBranchRatings(req as AuthenticatedRequest, res);
  });
}
