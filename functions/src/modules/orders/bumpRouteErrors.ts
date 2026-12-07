/**
 * Scoped HTTP mapping for the `/orders/bumpStatus` route ONLY.
 *
 * `bumpOrderStatus` throws DOCUMENTED refusals that already carry their own
 * `statusCode` and machine-readable `code` (orderStatus.ts):
 *   - 400 bad transition
 *   - 404 unknown order
 *   - 409 STALE_ORDER_STATUS     (screen moved on -> "refresh before acting")
 *   - 409 ORDER_STATUS_CONFLICT
 * The route used to honour only 400/404, so a documented 409 surfaced as a 500
 * and callers could not tell a deliberate refusal from a server fault.
 *
 * This helper keeps the mapping explicit and unit-testable without booting the
 * functions entrypoint. A documented refusal keeps `{ error, code }`; an
 * unexpected failure gets a FIXED 500 body (`ORDER_STATUS_UPDATE_FAILED`) and
 * a full server-side log — never its own message, code or stack.
 */
import { opaqueErrorBody } from "../../core/httpErrors";
import { staffErrorStatus } from "../../core/middleware";

export interface BumpRouteErrorResponse {
  status: number;
  body: { error: string; code?: string };
}

/** Statuses the service is allowed to decide for this route. */
const DOCUMENTED_STATUSES = new Set<number>([400, 403, 404, 409]);
/** Denial wording the service authors even without an explicit statusCode. */
const REFUSAL_MESSAGE = /^(Unauthorized|Forbidden)/;

export function bumpStatusErrorResponse(err: any): BumpRouteErrorResponse {
  const statusCode = err?.statusCode;
  const message = typeof err?.message === "string" ? err.message : "";
  // Only a service-authored refusal may speak. A raw Firestore/SDK throw with
  // statusCode 500 (or none at all) gets the fixed body below, never its text.
  const documented = DOCUMENTED_STATUSES.has(statusCode) || REFUSAL_MESSAGE.test(message);
  const status = documented
    ? DOCUMENTED_STATUSES.has(statusCode)
      ? statusCode
      : staffErrorStatus(err, 500)
    : 500;

  if (!documented) {
    return {
      status: 500,
      body: opaqueErrorBody(
        "orders/status",
        err,
        "Failed to update order status",
        "ORDER_STATUS_UPDATE_FAILED"
      ),
    };
  }

  const error = message || "Failed to update order status";
  const code = typeof err?.code === "string" && err.code ? err.code : undefined;
  return code ? { status, body: { error, code } } : { status, body: { error } };
}
