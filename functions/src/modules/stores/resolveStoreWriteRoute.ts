import type { Express, Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../../core/middleware";
import { validateBody } from "../../core/validation";
import { resolveStoreWrite, ResolveStoreWriteError } from "./resolveStoreWrite";

/** Fixed route of the server-owned closed-outlet writer contract. */
export const RESOLVE_STORE_WRITE_PATH = "/admin/stores/resolveWrite";

/** A Firestore document id as Firestore itself defines it. */
const storeDocumentId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !value.includes("/") && value !== "." && value !== "..", {
    message: "storeId is not a valid document id",
  });

/**
 * Wire contract of the Partner's closed-outlet save.
 *
 * The Partner client (`partnerFunctionsApi.resolveAdminStoreWrite`, called from
 * `adminStoresService.updateStore`) sends EXACTLY `{storeId, publicDoc}` and
 * nothing else, so the object is `.strict()`: a caller cannot smuggle a second
 * authority field (`branchId`, `storeStatus`) alongside the payload and have it
 * silently ignored. `publicDoc` stays a loose record because the projection is
 * a flat whitelist of scalars plus `hours`/`supports`/`pricing` maps; the entry
 * count is bounded so an oversized map cannot reach the transaction. Unknown
 * KEYS inside `publicDoc` are still dropped by `sanitizePublicStoreDoc`, which
 * is the defence-in-depth layer — this schema only bounds the envelope.
 */
export const resolveStoreWriteSchema = z
  .object({
    storeId: storeDocumentId,
    publicDoc: z
      .record(z.string(), z.unknown())
      .refine((doc) => Object.keys(doc).length <= 40, {
        message: "publicDoc must contain at most 40 entries",
      }),
  })
  .strict();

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
  app.post(
    RESOLVE_STORE_WRITE_PATH,
    requireAuth,
    // F06: the suspension gate must run before the handler. The service also
    // re-reads `users/{actorUid}.active` inside its transaction (defence in
    // depth), but a suspended brand owner must never reach it.
    requireRole(["brand_owner"]),
    validateBody(resolveStoreWriteSchema),
    (req, res) => {
      const authed = req as AuthenticatedRequest;
      if (!authed.user?.uid) {
        res.status(403).json({ code: "FORBIDDEN", error: "Forbidden: authentication required." });
        return;
      }
      void handleResolveStoreWrite(authed, res);
    }
  );
}
