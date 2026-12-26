import type { Express, Response } from "express";
import { z } from "zod";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../../core/middleware";
import { validateBody } from "../../core/validation";
import { firestoreDocIdSchema } from "../../core/docIds";
import { resolveStoreWrite, ResolveStoreWriteError } from "./resolveStoreWrite";

/** Fixed route of the server-owned closed-outlet writer contract. */
export const RESOLVE_STORE_WRITE_PATH = "/admin/stores/resolveWrite";

const MAX_PUBLIC_DOC_KEYS = 40;
const MAX_TEXT_LENGTH = 500;
const MAX_IMAGE_URL_LENGTH = 2048;
const MAX_HOURS_TEXT_LENGTH = 32;
const MAX_CONTAINER_ITEMS = 50;
const MAX_NESTING_DEPTH = 3;

const BOUNDED_TEXT_KEYS = new Set([
  "title",
  "branchId",
  "name",
  "address",
  "city",
  "area",
  "state",
  "pincode",
  "country",
  "phone",
  "status",
  "petpoojaRestId",
  "partnerBranchId",
  "turnOnAt",
  "createdAt",
  "updatedAt",
]);
const BOOLEAN_KEYS = new Set([
  "isOpen",
  "isBusy",
  "isRecentlyOpened",
  "isActive",
  "storeStatusOverride",
]);
const COORDINATE_BOUNDS: Record<string, readonly [number, number]> = {
  lat: [-90, 90],
  latitude: [-90, 90],
  lng: [-180, 180],
  longitude: [-180, 180],
};
const PRICING_BOUNDS: Record<string, number> = {
  gstRate: 100,
  packingChargePerItem: 100000,
  deliveryFeeFlat: 100000,
  freeDeliveryThreshold: 100000,
  minOrderAmount: 100000,
};

type RefinementContext = z.RefinementCtx;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refineBoundedValue(
  value: unknown,
  path: Array<string | number>,
  ctx: RefinementContext,
  depth: number
): void {
  if (depth > MAX_NESTING_DEPTH) {
    ctx.addIssue({ code: "custom", path, message: "publicDoc is nested too deeply" });
    return;
  }
  if (typeof value === "string") {
    if (value.length > MAX_IMAGE_URL_LENGTH) {
      ctx.addIssue({ code: "custom", path, message: "string value is too long" });
    }
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      ctx.addIssue({ code: "custom", path, message: "number must be finite" });
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_CONTAINER_ITEMS) {
      ctx.addIssue({ code: "custom", path, message: "array is too large" });
      return;
    }
    value.forEach((entry, index) => refineBoundedValue(entry, [...path, index], ctx, depth + 1));
    return;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_CONTAINER_ITEMS) {
      ctx.addIssue({ code: "custom", path, message: "map has too many entries" });
      return;
    }
    for (const key of keys) {
      refineBoundedValue(value[key], [...path, key], ctx, depth + 1);
    }
  }
}

function refinePublicStoreDoc(doc: Record<string, unknown>, ctx: RefinementContext): void {
  const keys = Object.keys(doc);
  if (keys.length > MAX_PUBLIC_DOC_KEYS) {
    ctx.addIssue({
      code: "custom",
      path: [],
      message: "publicDoc must contain at most 40 entries",
    });
  }
  for (const key of keys) {
    const value = doc[key];
    if (BOUNDED_TEXT_KEYS.has(key)) {
      if (value !== undefined && value !== null && typeof value !== "string") {
        ctx.addIssue({ code: "custom", path: [key], message: "must be a string or null" });
      } else if (typeof value === "string" && value.length > MAX_TEXT_LENGTH) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `must be at most ${MAX_TEXT_LENGTH} characters`,
        });
      }
      continue;
    }
    if (key === "imageUrl") {
      if (value !== undefined && value !== null && typeof value !== "string") {
        ctx.addIssue({ code: "custom", path: [key], message: "must be a string or null" });
      } else if (typeof value === "string" && value.length > MAX_IMAGE_URL_LENGTH) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `must be at most ${MAX_IMAGE_URL_LENGTH} characters`,
        });
      }
      continue;
    }
    if (COORDINATE_BOUNDS[key]) {
      if (value === null || value === undefined) continue;
      const [min, max] = COORDINATE_BOUNDS[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `must be a number between ${min} and ${max} or null`,
        });
      }
      continue;
    }
    if (key === "hours") {
      if (value === null || value === undefined) continue;
      if (!isPlainRecord(value)) {
        ctx.addIssue({ code: "custom", path: [key], message: "hours must be a map or null" });
        continue;
      }
      if (Object.keys(value).length > 10) {
        ctx.addIssue({ code: "custom", path: [key], message: "hours has too many entries" });
      }
      for (const field of ["open", "close"] as const) {
        const entry = value[field];
        if (entry === undefined || entry === null) continue;
        if (typeof entry !== "string") {
          ctx.addIssue({ code: "custom", path: [key, field], message: "must be a string" });
        } else if (entry.length > MAX_HOURS_TEXT_LENGTH) {
          ctx.addIssue({
            code: "custom",
            path: [key, field],
            message: `must be at most ${MAX_HOURS_TEXT_LENGTH} characters`,
          });
        }
      }
      refineBoundedValue(value, [key], ctx, 1);
      continue;
    }
    if (key === "supports") {
      if (value === null || value === undefined) continue;
      if (!isPlainRecord(value)) {
        ctx.addIssue({ code: "custom", path: [key], message: "supports must be a map or null" });
        continue;
      }
      if (Object.keys(value).length > 10) {
        ctx.addIssue({ code: "custom", path: [key], message: "supports has too many entries" });
      }
      for (const field of ["delivery", "takeaway", "dineIn"] as const) {
        const entry = value[field];
        if (entry !== undefined && typeof entry !== "boolean") {
          ctx.addIssue({ code: "custom", path: [key, field], message: "must be a boolean" });
        }
      }
      refineBoundedValue(value, [key], ctx, 1);
      continue;
    }
    if (key === "pricing") {
      if (value === null || value === undefined) continue;
      if (!isPlainRecord(value)) {
        ctx.addIssue({ code: "custom", path: [key], message: "pricing must be a map or null" });
        continue;
      }
      if (Object.keys(value).length > 20) {
        ctx.addIssue({ code: "custom", path: [key], message: "pricing has too many entries" });
      }
      for (const [field, max] of Object.entries(PRICING_BOUNDS)) {
        const entry = value[field];
        if (entry === undefined || entry === null) continue;
        if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0 || entry > max) {
          ctx.addIssue({
            code: "custom",
            path: [key, field],
            message: `must be a number between 0 and ${max}`,
          });
        }
      }
      refineBoundedValue(value, [key], ctx, 1);
      continue;
    }
    if (BOOLEAN_KEYS.has(key)) {
      if (value !== undefined && typeof value !== "boolean") {
        ctx.addIssue({ code: "custom", path: [key], message: "must be a boolean" });
      }
      continue;
    }
    refineBoundedValue(value, [key], ctx, 0);
  }
}

/**
 * Wire contract of the Partner's closed-outlet save.
 *
 * The Partner client (`partnerFunctionsApi.resolveAdminStoreWrite`, called from
 * `adminStoresService.updateStore`) sends EXACTLY `{storeId, publicDoc}` and
 * nothing else, so the object is `.strict()`: a caller cannot smuggle a second
 * authority field (`branchId`, `storeStatus`) alongside the payload and have it
 * silently ignored. `publicDoc` stays a loose record because the projection is
 * a flat whitelist of scalars plus `hours`/`supports`/`pricing` maps; the entry
 * count and every field/container are bounded so an oversized or out-of-range
 * payload cannot reach the transaction. Unknown KEYS inside `publicDoc` are
 * still dropped by `sanitizePublicStoreDoc`, which is the defence-in-depth
 * layer — this schema bounds the envelope and known values.
 */
export const resolveStoreWriteSchema = z
  .object({
    storeId: firestoreDocIdSchema,
    publicDoc: z
      .record(z.string(), z.unknown())
      .superRefine((doc, ctx) => refinePublicStoreDoc(doc, ctx)),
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
      req.user?.uid ?? "",
      req.user?.email ?? null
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
