import type { Response } from "express";

/**
 * SEC-H1: the ONLY shape a handler may answer an unhandled failure with.
 *
 * Before this helper, twelve catch blocks answered `{ error: err.message }`.
 * That message is Firestore's ("7 PERMISSION_DENIED: Missing or insufficient
 * permissions"), a provider's ("Request failed with status code 401"), or a
 * stack-adjacent internal string — none of which a client can act on, and all
 * of which describe the backend to whoever asked. Two of those blocks sit on
 * the CREDENTIAL-LESS store-status admission of `/petpooja/webhook`, so the
 * text was reachable by any caller who knew the URL.
 *
 * The contract now: a static, endpoint-specific message plus a stable machine
 * code on the wire; the real error (message, stack, provider payload) goes to
 * the server log, where the operator can actually use it.
 *
 * Never interpolate anything request-derived into `message` or `code`: that is
 * how the leak comes back.
 */
export interface InternalErrorSurface {
  /** Where it failed, e.g. "tickets/create". Log prefix only. */
  scope: string;
  /** The ONLY text the caller sees. Must be a literal. */
  message: string;
  /** Stable machine-readable code for the same failure. */
  code: string;
}

/** Log the real error server-side and answer 500 with the fixed surface. */
export function respondInternalError(
  res: Response,
  error: unknown,
  surface: InternalErrorSurface
): void {
  console.error(`[${surface.scope}] request failed:`, error);
  res.status(500).json({ error: surface.message, code: surface.code });
}
