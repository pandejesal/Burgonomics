import type { Express, Request, Response } from "express";
import { FieldPath } from "firebase-admin/firestore";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { db } from "../../core/firebase";
import { resolveClientAddress } from "../../core/clientAddress";
import {
  assertBranchAccess,
  isBrandAdminClaim,
  MAX_STORE_REFERENCE_LENGTH,
  requireAuth,
  requireRole,
  STAFF_ROLES,
  type AuthenticatedRequest,
  type StaffCaller,
} from "../../core/middleware";
import { isStorefrontOpen } from "../payments/outletStatus";
import { resolvePackagingFeeSnapshot } from "../payments/branchPricing";
import { FREE_DELIVERY_THRESHOLD_PAISE, GST_RATE } from "../payments/taxRates";
import { resolveStoreOutletIds } from "./privateOutletIds";

/**
 * Replacement read channels for the two outlet ids being removed from the
 * anonymously-readable `stores` / `admin_stores` documents.
 *
 * Phase 1 neither removes the public fields nor changes a client: these routes
 * are additive. Every handler reads the private copy first through
 * `resolveStoreOutletIds`, so the moment the public fields are deleted the
 * answers are unchanged. The anonymous routes are deliberately narrow: a menu
 * gets ONLY the restId, a checkout gets ONLY the branch link + fee fields, and
 * neither ever receives the other tenant's identifiers.
 */
export const MENU_SCOPE_PATH = "/stores/:storeId/menu-scope";
export const CHECKOUT_CONFIG_PATH = "/stores/:storeId/checkout-config";
export const STORE_LINK_PATH = "/stores/:storeId/link";
export const ADMIN_STORES_PATH = "/admin/stores";

/** Public routes get their own budget, on top of the app-wide limiter. */
export const PUBLIC_OUTLET_LINK_WINDOW_MS = 60_000;
export const PUBLIC_OUTLET_LINK_MAX = 30;

export const publicOutletLinkLimiter = rateLimit({
  windowMs: PUBLIC_OUTLET_LINK_WINDOW_MS,
  max: PUBLIC_OUTLET_LINK_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later", code: "RATE_LIMITED" },
  // Anonymous callers: the rightmost XFF entry is the real client (matching
  // the API's shared address resolver); a direct socket address is the default.
  keyGenerator: (req: Request) =>
    `outlet-link:${ipKeyGenerator(
      resolveClientAddress(req.headers["x-forwarded-for"], req.socket?.remoteAddress)
    )}`,
  validate: { forwardedHeader: false },
});

/** Fields a guest checkout may need, copied explicitly — never the whole doc. */
export const CHECKOUT_FEE_FIELDS = [
  "pricing",
  "deliveryFee",
  "deliveryRadiusKm",
  "etaMinutes",
  "minPrepMinutes",
  "pickupEtaMinutes",
  "hours",
  "supports",
  "isOpen",
  "status",
  "storeStatusOverride",
  // The foundation parser is source-aware (a POS-sourced marker is not a
  // staff close); omitting the source made every legacy marker read as a
  // staff close on the customer side.
  "storeStatusSource",
] as const;

export const ADMIN_LIST_FIELDS = [
  "title",
  "name",
  "address",
  "city",
  "area",
  "state",
  "pincode",
  "lat",
  "lng",
  "imageUrl",
  "hours",
  "supports",
  "pricing",
  "isOpen",
  "isBusy",
  "etaMinutes",
  "pickupEtaMinutes",
  "deliveryFee",
  "deliveryRadiusKm",
  "status",
  "storeStatusOverride",
  "storeStatusSource",
] as const;

/** The staff list is paged: NEVER a full-collection scan + unbounded reads. */
export const DEFAULT_ADMIN_LIST_PAGE = 100;
export const MAX_ADMIN_LIST_PAGE = 200;

function pageLimit(req: Request): number {
  const raw = req.query?.limit;
  const value = typeof raw === "string" ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= 1
    ? Math.min(value, MAX_ADMIN_LIST_PAGE)
    : DEFAULT_ADMIN_LIST_PAGE;
}

function pageCursor(req: Request): string | undefined {
  const raw = req.query?.startAfter;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const cursor = raw.trim();
  return cursor.length <= MAX_STORE_REFERENCE_LENGTH && !cursor.includes("/") ? cursor : undefined;
}

interface Storefront {
  collection: "stores" | "admin_stores";
  data: Record<string, any>;
}

function storeIdFrom(req: Request): string {
  const raw = req.params?.storeId;
  if (typeof raw !== "string") return "";
  const id = raw.trim();
  return id && id.length <= MAX_STORE_REFERENCE_LENGTH && !id.includes("/") ? id : "";
}

function notFound(res: Response): void {
  res.status(404).json({ code: "STORE_NOT_LINKED", error: "This outlet isn't linked yet." });
}

function badRequest(res: Response): void {
  res.status(400).json({ code: "INVALID_STORE_ID", error: "A valid store id is required." });
}

function unavailable(res: Response): void {
  res.status(503).json({ code: "STORE_LOOKUP_UNAVAILABLE", error: "Please try again." });
}

/** Customer precedence: `stores` wins, `admin_stores` is the fallback. */
async function loadStorefront(storeId: string): Promise<Storefront | null> {
  for (const collection of ["stores", "admin_stores"] as const) {
    const snap = await db.collection(collection).doc(storeId).get();
    if (snap?.exists) {
      return { collection, data: (snap.data() || {}) as Record<string, any> };
    }
  }
  return null;
}

export async function handleMenuScope(req: Request, res: Response): Promise<void> {
  const storeId = storeIdFrom(req);
  if (!storeId) return badRequest(res);
  try {
    const storefront = await loadStorefront(storeId);
    if (!storefront) return notFound(res);
    const { restId } = await resolveStoreOutletIds(storeId, storefront.data);
    if (!restId) return notFound(res);
    res.status(200).json({ restId });
  } catch {
    // A failed READ is not "unlinked" — same rule as branchResolver.
    unavailable(res);
  }
}

export async function handleCheckoutConfig(req: Request, res: Response): Promise<void> {
  const storeId = storeIdFrom(req);
  if (!storeId) return badRequest(res);
  try {
    const storefront = await loadStorefront(storeId);
    if (!storefront) return notFound(res);
    const { branchId } = await resolveStoreOutletIds(storeId, storefront.data);
    if (!branchId) return notFound(res);
    const payload: Record<string, unknown> = { branchId, acceptsOnline: isStorefrontOpen(storefront.data) === true };
    for (const field of CHECKOUT_FEE_FIELDS) {
      if (storefront.data[field] !== undefined) payload[field] = storefront.data[field];
    }
    // The branch document is the server's pricing authority. Stale legacy
    // `pricing` display fields on the storefront doc must never contradict the
    // fees the server actually charges (e.g. a removed ₹5/item packing charge
    // or a static ₹40 delivery fee next to a dynamic Borzo quote).
    const branchSnap = await db.collection("branches").doc(branchId).get();
    if (branchSnap?.exists) {
      const branch = (branchSnap.data() || {}) as Record<string, any>;
      const storefrontPricing =
        storefront.data.pricing &&
        typeof storefront.data.pricing === "object" &&
        !Array.isArray(storefront.data.pricing)
          ? (storefront.data.pricing as Record<string, any>)
          : {};
      const packagingFee = resolvePackagingFeeSnapshot({
        packaging: branch.packaging ?? null,
        branchFee:
          typeof branch.packagingFee === "number" && Number.isFinite(branch.packagingFee)
            ? branch.packagingFee
            : undefined,
        orderType: "takeaway",
      }).fee;
      const taxes = Array.isArray(branch.petpoojaTaxes) ? branch.petpoojaTaxes : [];
      const taxPercent = taxes.reduce((sum: number, row: any) => {
        const rate = Number(row?.rate);
        return Number.isFinite(rate) && rate > 0 ? sum + rate : sum;
      }, 0);
      const gstRate =
        taxPercent > 0
          ? taxPercent / 100
          : typeof storefrontPricing.gstRate === "number" &&
              Number.isFinite(storefrontPricing.gstRate)
            ? storefrontPricing.gstRate
            : GST_RATE;
      const pricing: Record<string, number> = {
        gstRate,
        packingChargePerItem: packagingFee,
        freeDeliveryThreshold: FREE_DELIVERY_THRESHOLD_PAISE / 100,
      };
      const minOrderAmount = Number(storefrontPricing.minOrderAmount);
      if (Number.isFinite(minOrderAmount) && minOrderAmount >= 0) {
        pricing.minOrderAmount = minOrderAmount;
      }
      payload.pricing = pricing;
      // Courier delivery is quoted per order; there is no static flat fee.
      delete payload.deliveryFee;
    }
    res.status(200).json(payload);
  } catch {
    unavailable(res);
  }
}

export async function handleStoreLink(req: AuthenticatedRequest, res: Response): Promise<void> {
  const caller = req.user as StaffCaller | undefined;
  if (!caller || (!caller.uid && !caller.email && !caller.role)) {
    res.status(401).json({ code: "UNAUTHORIZED", error: "Authentication required." });
    return;
  }
  const storeId = storeIdFrom(req);
  if (!storeId) return badRequest(res);
  try {
    const storefront = await loadStorefront(storeId);
    if (!storefront) return notFound(res);
    const ids = await resolveStoreOutletIds(storeId, storefront.data);
    if (!ids.branchId) return notFound(res);
    // A scoped operator may only read the link of an outlet they own. Brand
    // admins pass; an anonymous caller never reaches this handler.
    assertBranchAccess(caller, ids.branchId);
    res.status(200).json({
      storeId,
      branchId: ids.branchId,
      restId: ids.restId ?? null,
    });
  } catch (err: any) {
    const status = err?.statusCode ?? (String(err?.message || "").startsWith("Forbidden") ? 403 : 500);
    res.status(status === 403 ? 403 : 500).json({
      code: status === 403 ? "FORBIDDEN" : "STORE_LINK_UNAVAILABLE",
      error: status === 403 ? "Forbidden: branch is outside your assigned branches" : "Please try again.",
    });
  }
}

export async function handleAdminStores(req: AuthenticatedRequest, res: Response): Promise<void> {
  const caller = req.user as StaffCaller | undefined;
  if (!caller || (!caller.uid && !caller.email && !caller.role)) {
    res.status(401).json({ code: "UNAUTHORIZED", error: "Authentication required." });
    return;
  }
  try {
    const limit = pageLimit(req);
    const cursor = pageCursor(req);
    const col = db.collection("admin_stores");
    let query: any = col;
    if (typeof col.orderBy === "function") {
      const idField =
        typeof FieldPath === "function" && typeof FieldPath.documentId === "function"
          ? FieldPath.documentId()
          : "__name__";
      query = col.orderBy(idField).limit(limit);
      if (cursor) query = query.startAfter(cursor);
    }
    const snap = await query.get();
    // Local double fallback only: a real Firestore query above is already
    // bounded; the slice keeps test doubles honest about the page contract.
    const docs: any[] = snap?.docs || [];
    const page = typeof col.orderBy === "function" ? docs : docs.slice(0, limit);
    const stores: Array<Record<string, unknown>> = [];
    for (const doc of page) {
      if (!doc?.id) continue;
      const data = doc.data?.() ?? {};
      const ids = await resolveStoreOutletIds(String(doc.id), data);
      if (!ids.branchId) continue;
      if (!isBrandAdminClaim(caller) && !(caller.branchIds || []).includes(ids.branchId)) continue;
      const row: Record<string, unknown> = { id: String(doc.id) };
      for (const field of ADMIN_LIST_FIELDS) {
        const value = data[field];
        if (value !== undefined) row[field] = value;
      }
      // The private fields are injected from the PRIVATE copy, never from the
      // public document, so a caller cannot read another branch through them.
      row.partnerBranchId = ids.branchId;
      row.petpoojaRestId = ids.restId ?? null;
      stores.push(row);
    }
    res.status(200).json({
      stores,
      limit,
      nextCursor: page.length === limit && page[page.length - 1]?.id
        ? String(page[page.length - 1].id)
        : null,
    });
  } catch {
    unavailable(res);
  }
}

/**
 * Additive registration. Auth and the public budget are mounted HERE so a
 * caller can never skip them by reaching the handler through another route.
 */
export function registerOutletLinkRoutes(app: Express): void {
  app.get(MENU_SCOPE_PATH, publicOutletLinkLimiter, (req, res) => {
    void handleMenuScope(req, res);
  });
  app.get(CHECKOUT_CONFIG_PATH, publicOutletLinkLimiter, (req, res) => {
    void handleCheckoutConfig(req, res);
  });
  app.get(STORE_LINK_PATH, requireAuth, requireRole([...STAFF_ROLES]), (req, res) => {
    void handleStoreLink(req as AuthenticatedRequest, res);
  });
  app.get(ADMIN_STORES_PATH, requireAuth, requireRole([...STAFF_ROLES]), (req, res) => {
    void handleAdminStores(req as AuthenticatedRequest, res);
  });
}
