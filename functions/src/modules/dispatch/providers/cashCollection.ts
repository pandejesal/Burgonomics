/**
 * Courier cash-collection contract (fix wave `cod-courier`, 2026-11-22).
 *
 * Pure helpers shared by the branch COD gate and the two courier adapters.
 * No Firestore, no network, no client input: the amount always comes from the
 * server-written `cashDuePaise`. The typed provider refusal keeps the router's
 * failover classification; readiness helpers remain for historical reads only.
 *
 * Owner decision 2026-11-26 (SUPERSEDES the 2026-11-22 courier-COD launch):
 * there is NO cash on delivery at launch. Legacy branch/provider readiness flags
 * are kept only to describe history; they can never authorise a PAYABLE cash
 * delivery checkout or a new/rebooked courier booking. A server-verified zero
 * due collects nothing and follows the ordinary prepaid path.
 */

import { ProviderDispatchError } from "../types";

export type CourierProviderId = "borzo" | "shadowfax";

export interface CodCourierReadiness {
  enabled: boolean;
  providers: Record<CourierProviderId, boolean>;
}

export const COURIER_COD_DISABLED_MESSAGE =
  "Delivery orders must be paid online. Courier cash collection is not available at launch. " +
  "Cash is available for takeaway and dine-in only.";

export const DEFAULT_COURIER_COD_READINESS: CodCourierReadiness = {
  enabled: false,
  providers: { borzo: false, shadowfax: false },
};

const COURIER_PROVIDERS: readonly CourierProviderId[] = ["borzo", "shadowfax"];

function codError(code: string, message: string): Error {
  const err: any = new Error(message);
  err.code = code;
  err.statusCode = 409;
  return err;
}

/** Clone the OFF default so callers cannot mutate the shared constant. */
export function defaultCourierCodReadiness(): CodCourierReadiness {
  return {
    enabled: DEFAULT_COURIER_COD_READINESS.enabled,
    providers: { ...DEFAULT_COURIER_COD_READINESS.providers },
  };
}

/**
 * Parse `branches/{id}.cashOnDelivery.courierCod` (or the snapshot on an order).
 * Absent/falsy means OFF. A malformed flag refuses loudly — never "assume ready".
 */
export function resolveCourierCodReadiness(raw: unknown, branchId?: string): CodCourierReadiness {
  if (raw === undefined || raw === null) return defaultCourierCodReadiness();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      `branch courierCod config is not an object for ${branchId || "(unknown)"} — refusing cash delivery`
    );
  }
  const block = raw as Record<string, unknown>;
  if (block.enabled !== undefined && typeof block.enabled !== "boolean") {
    throw new Error(
      `branch courierCod.enabled is not a boolean for ${branchId || "(unknown)"} — refusing cash delivery`
    );
  }
  const rawProviders = block.providers;
  const providers = defaultCourierCodReadiness().providers;
  if (rawProviders !== undefined && rawProviders !== null) {
    if (typeof rawProviders !== "object" || Array.isArray(rawProviders)) {
      throw new Error(
        `branch courierCod.providers is not an object for ${branchId || "(unknown)"} — refusing cash delivery`
      );
    }
    for (const key of Object.keys(rawProviders)) {
      if (!COURIER_PROVIDERS.includes(key as CourierProviderId)) {
        throw new Error(
          `branch courierCod.providers names unknown provider "${key}" for ${branchId || "(unknown)"} — refusing cash delivery`
        );
      }
    }
    for (const provider of COURIER_PROVIDERS) {
      const value = (rawProviders as Record<string, unknown>)[provider];
      if (value !== undefined && typeof value !== "boolean") {
        throw new Error(
          `branch courierCod.providers.${provider} is not a boolean for ${branchId || "(unknown)"} — refusing cash delivery`
        );
      }
      providers[provider] = value === true;
    }
  }
  return { enabled: block.enabled === true, providers };
}

/** A provider is ready only when BOTH the branch switch and its own flag are on. */
export function courierCodReady(
  readiness: CodCourierReadiness | undefined | null,
  provider: CourierProviderId
): boolean {
  return readiness?.enabled === true && readiness.providers?.[provider] === true;
}

/** At least one courier must be explicitly ready before delivery COD is offered. */
export function anyCourierCodReady(readiness: CodCourierReadiness | undefined | null): boolean {
  return COURIER_PROVIDERS.some((provider) => courierCodReady(readiness, provider));
}

/**
 * Only Borzo/Shadowfax quotes approved BOTH at checkout (order snapshot) and
 * now (live branch) survive COD ranking. A courier enabled after checkout must
 * not win the fare confirmation or the booking.
 */
export function codReadyQuotes<T extends { provider: string }>(
  quotes: T[],
  current: CodCourierReadiness | undefined | null,
  snapshot?: CodCourierReadiness | null
): T[] {
  return quotes.filter(
    (q) =>
      (q.provider === "borzo" || q.provider === "shadowfax") &&
      courierCodReady(current, q.provider) &&
      (snapshot === undefined || courierCodReady(snapshot, q.provider))
  );
}

/** Server marker only — a body-supplied "cash" claim is never trusted here. */
export function isServerCashOrder(order: Record<string, any> | undefined): boolean {
  if (!order || typeof order !== "object") return false;
  if (order.paymentChannel === "cash" || order.payment?.channel === "cash") return true;
  const method = String(
    order.payment?.method ?? order.paymentMethod ?? order.orderPaymentMethod ?? ""
  )
    .trim()
    .toLowerCase();
  return method === "cod" || method === "cash";
}

function isDeliveryOrder(order: Record<string, any> | undefined): boolean {
  const type = order?.orderType ?? order?.fulfillment ?? order?.fulfillmentType;
  return typeof type !== "string" || type === "delivery";
}

/** A COD order whose money must be collected at the door by a courier. */
export function isCourierCashDelivery(order: Record<string, any> | undefined): boolean {
  return isServerCashOrder(order) && isDeliveryOrder(order);
}

/** The only amount a courier may be told to collect: the server's cashDuePaise. */
export function courierCashDuePaise(order: Record<string, any> | undefined): number | null {
  if (!isServerCashOrder(order)) return null;
  const raw = order?.cashDuePaise;
  // Never coerce: Number(null) / Number("") are 0 and a blank string is not a
  // promise to collect nothing. Only a raw non-negative safe integer is money.
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
    throw codError("COD_CASH_DUE_MISSING", "COD order has no valid server cashDuePaise — refusing to book");
  }
  return raw;
}

/** Borzo `money` is a JSON string with exactly two decimals (docs, line 141-144). */
export function borzoMoneyString(paise: number): string {
  if (typeof paise !== "number" || !Number.isSafeInteger(paise) || paise < 0) {
    throw new Error(`Invalid Borzo money amount: ${paise}`);
  }
  const rupees = Math.floor(paise / 100);
  const remainder = paise % 100;
  return `${rupees}.${String(remainder).padStart(2, "0")}`;
}

/**
 * Per-provider booking/payload gate. At launch NO payable cash delivery may be
 * booked by any courier, regardless of legacy readiness flags in the order
 * snapshot or the branch. The typed `not_serviced` refusal keeps the router's
 * normal failover classification; it simply never finds a ready provider for
 * cash. A server-verified zero due has nothing to collect and stays allowed.
 */
export function assertCourierCodProviderReady(
  order: Record<string, any> | undefined,
  provider: CourierProviderId,
  _current?: CodCourierReadiness
): void {
  if (!isCourierCashDelivery(order)) return;
  // Fail closed on a missing/blank amount before applying the launch policy.
  const cashDue = courierCashDuePaise(order);
  if (cashDue !== null && cashDue > 0) {
    throw new ProviderDispatchError(provider, "not_serviced", COURIER_COD_DISABLED_MESSAGE);
  }
}

/**
 * Live branch approval for courier cash. Read fresh (no pricing cache) so a
 * revocation stops the next booking; any read/parse failure is OFF.
 */
export async function loadCurrentCourierCodReadiness(
  branchId?: string
): Promise<CodCourierReadiness> {
  if (!branchId) return defaultCourierCodReadiness();
  try {
    const { db } = await import("../../../core/firebase");
    if (!db || typeof db.collection !== "function") return defaultCourierCodReadiness();
    const snap = await db.collection("branches").doc(branchId).get();
    if (!snap.exists) return defaultCourierCodReadiness();
    return resolveCourierCodReadiness(snap.data()?.cashOnDelivery?.courierCod, branchId);
  } catch (err: any) {
    console.error(
      `[dispatch] courier COD readiness unreadable for ${branchId}; refusing cash delivery`,
      err?.message || err
    );
    return defaultCourierCodReadiness();
  }
}

/**
 * Common NEW-booking/rebooking gate for both courier adapters. No branch read
 * and no legacy flag can change the launch answer for a payable cash delivery;
 * an existing live booking is replayed read-only by the router before this is
 * ever reached, so history, status and reconciliation are untouched.
 */
export async function assertCourierCodBookingAllowed(
  order: Record<string, any> | undefined,
  provider: CourierProviderId
): Promise<void> {
  if (!isCourierCashDelivery(order)) return;
  assertCourierCodProviderReady(order, provider);
}
