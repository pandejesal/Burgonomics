import type { Response } from "express";

/**
 * FIX-H1 (and the twelve unconditional sites before it): the ONLY shape a
 * handler may answer an unhandled failure with.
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

/**
 * The denial wording this codebase attaches to a DELIBERATE refusal rather than
 * to a crash: `staffErrorStatus` maps "Unauthorized"/"Forbidden" to 401/403, and
 * the claims service throws "Permission denied: ..." for a role refusal. These
 * are the only message prefixes that are ever allowed on the wire — the check is
 * deliberately prefix-anchored and case-sensitive so a backend string such as
 * Firestore's "7 PERMISSION_DENIED: ..." cannot match it.
 */
const REFUSAL_MESSAGE_PREFIXES = ["Unauthorized", "Forbidden", "Permission denied"] as const;

/**
 * True when the thrown value is a refusal the SERVICE authored, i.e. it carries
 * an HTTP status the service deliberately attached, or it uses one of the
 * denial prefixes above. Everything else — a Firestore PERMISSION_DENIED, a
 * provider SDK error, a TypeError from a bad assumption — is an internal
 * failure whose text must never reach the client.
 */
export function isServiceRefusal(error: unknown): boolean {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === "number" && status >= 400 && status < 600) return true;
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message !== "string") return false;
  return REFUSAL_MESSAGE_PREFIXES.some((prefix) => message.startsWith(prefix));
}

/**
 * Errors built from a PAYMENT PROVIDER's HTTP response (the Razorpay refund
 * wrapper, the SDK's order-create failure) are tagged by the client that
 * received them: `gatewayStatus`/`statusCode` keep the provider's HTTP status
 * (the claim-release classifier reads them) and `message` keeps the provider's
 * description FOR THE LOG. The marker is what tells the route helper that the
 * text and the status describe the provider, not this service, so the client
 * gets a fixed surface instead.
 *
 * Never set this on a refusal we authored: those must keep speaking.
 */
export interface ProviderFailureSurface {
  /** 502/503 — the provider is upstream of us and failed. */
  status?: number;
  /** The ONLY text the caller sees. Must be a literal. */
  message: string;
  /** Stable machine-readable code for the same failure. */
  code: string;
}

const DEFAULT_PROVIDER_FAILURE: Required<ProviderFailureSurface> = {
  status: 502,
  message: "Payment provider request failed — please retry shortly.",
  code: "PAYMENT_PROVIDER_ERROR",
};

/** True when the thrown value came from a provider HTTP response. */
export function isProviderOriginError(error: unknown): boolean {
  const origin = (error as { providerOrigin?: unknown } | null)?.providerOrigin;
  return typeof origin === "string" && origin.length > 0;
}

export interface RouteErrorSurface extends InternalErrorSurface {
  /**
   * Fields the TYPED body carries. Never applied to the opaque 500: a failure we
   * did not author must not shape the response beyond status + fixed message.
   */
  extra?: Record<string, unknown>;
  /**
   * The fixed surface a PROVIDER-ORIGIN error answers with. Omit for the shared
   * 502 `PAYMENT_PROVIDER_ERROR` default; set it where the route documents its
   * own provider code (refund's 502 `REFUND_GATEWAY_FAILED`).
   */
  providerFailure?: ProviderFailureSurface;
  /**
   * Set ONLY where the route's own status mapping falls back to a 4xx for an
   * error it does not recognise (verifyPayment's `: 400`, assignRole/revokeRole's
   * `: 400`). There, an unrecognised error is a crash wearing a 4xx, so it is
   * answered as one. Sites whose 4xx fallback IS the contract (resolveKot's 409,
   * the divergence 409) leave this off: their service refusals are plain Errors
   * and must keep their status and wording.
   */
  opaqueWhenUntyped?: boolean;
}

/**
 * The one way a route catch block answers a thrown service error.
 *
 * `status` stays the caller's own mapping — this helper never invents a status,
 * so no route's documented contract changes. What it decides is whether the
 * error is ALLOWED to speak:
 *   • a 500 means "this route crashed": the body is the fixed message + code and
 *     `error` is logged, whatever the throw said;
 *   • a 4xx/5xx the service deliberately chose keeps its status and its literal
 *     message (that text IS the client contract);
 *   • only where the site says so (`opaqueWhenUntyped`), an error the service did
 *     not author — mapped to a 4xx by a fallback — is answered as the crash it
 *     is instead of being dressed up as a refusal;
 *   • a PROVIDER-origin error (marked by the client that received the provider's
 *     response) never speaks: its status and description are logged and the
 *     route's fixed provider surface answers instead.
 */
export function respondRouteError(
  res: Response,
  error: unknown,
  status: number,
  surface: RouteErrorSurface
): void {
  // A PROVIDER's refusal/fault is never echoed: `message` is the provider's
  // description and `statusCode` its HTTP status. Log both (an operator needs
  // them) and answer the route's fixed provider surface. Checked BEFORE the
  // status branches so a provider error mapped to 500 by a route's allowlist is
  // still answered as the upstream failure it is.
  if (isProviderOriginError(error)) {
    respondProviderError(res, error, surface);
    return;
  }
  if (status === 500) {
    respondInternalError(res, error, surface);
    return;
  }
  // A 2xx status here is a deliberate "not a failure, retry later" signal
  // (verifyPayment's 202 CAPTURE_FULFILLMENT_PENDING). It is authored by this
  // service, so it must pass through with its code — collapsing it into the
  // opaque 500 makes the client treat a live capture as a hard failure and
  // re-pay. `isServiceRefusal` only recognises 4xx/5xx, so this branch must
  // come before the opaque-when-untyped check.
  if (status >= 200 && status < 300) {
    const rawAccepted = (error as { message?: unknown } | null)?.message;
    const acceptedMessage =
      typeof rawAccepted === "string" && rawAccepted.length > 0
        ? rawAccepted
        : surface.message;
    res.status(status).json({ error: acceptedMessage, ...(surface.extra ?? {}) });
    return;
  }
  if (surface.opaqueWhenUntyped === true && !isServiceRefusal(error)) {
    respondInternalError(res, error, surface);
    return;
  }
  const raw = (error as { message?: unknown } | null)?.message;
  const message = typeof raw === "string" && raw.length > 0 ? raw : surface.message;
  res.status(status).json({ error: message, ...(surface.extra ?? {}) });
}

/**
 * Answers a provider-origin failure with a fixed body.
 *
 * The log line carries the provider name, the provider status and the
 * description the client must never see — and nothing else: the wrapper bounds
 * the description, and no request/response payload body is ever attached here.
 */
function respondProviderError(
  res: Response,
  error: unknown,
  surface: RouteErrorSurface
): void {
  const provider = String((error as { providerOrigin?: unknown }).providerOrigin);
  const rawStatus = (error as { gatewayStatus?: unknown; statusCode?: unknown } | null);
  const providerStatus = Number(rawStatus?.gatewayStatus ?? rawStatus?.statusCode);
  const description = (error as { message?: unknown } | null)?.message;
  // Bounded like the wrapper: the description is the provider's own text, and
  // nothing request- or payload-derived is ever appended here.
  const loggedDescription =
    typeof description === "string" && description.length > 0
      ? description.slice(0, 500)
      : "no description";
  console.error(
    `[${surface.scope}] provider ${provider} failed` +
      `${Number.isFinite(providerStatus) ? ` (status ${providerStatus})` : ""}: ` +
      loggedDescription
  );

  const failure = surface.providerFailure ?? DEFAULT_PROVIDER_FAILURE;
  res.status(failure.status ?? DEFAULT_PROVIDER_FAILURE.status).json({
    error: failure.message,
    code: failure.code,
  });
}

/**
 * The fixed body for a failure a route did NOT author. Use in helpers that
 * return a body instead of writing the response themselves: the full error
 * goes to the server log (the same boundary `respondInternalError` uses), and
 * only literals go on the wire.
 */
export function opaqueErrorBody(
  scope: string,
  error: unknown,
  fallbackMessage: string,
  fallbackCode: string
): { error: string; code: string } {
  console.error(`[${scope}] request failed (opaque response):`, error);
  return { error: fallbackMessage, code: fallbackCode };
}

/**
 * The anonymous `/dispatch/quote` surface: a provider's own error text or raw
 * response body is for OUR logs only. Only the provider name and its stable
 * outcome class cross the wire; malformed entries are dropped, never echoed.
 */
export function publicProviderOutcomes(
  providers: unknown
): Array<{ provider: string; outcome: string }> {
  if (!Array.isArray(providers)) return [];
  const safe: Array<{ provider: string; outcome: string }> = [];
  for (const entry of providers) {
    if (!entry || typeof entry !== "object") continue;
    const provider = (entry as { provider?: unknown }).provider;
    const outcome = (entry as { outcome?: unknown }).outcome;
    if (typeof provider !== "string" || !provider) continue;
    if (typeof outcome !== "string" || !outcome) continue;
    safe.push({ provider, outcome });
  }
  return safe;
}

/**
 * SUCCESS shape for the anonymous `/dispatch/quote` response. Keeping only
 * `{provider, outcome}` here would strip the fare/quote id the client needs to
 * book, so successful entries get an EXPLICIT allowlist of pricing fields.
 * Provider diagnostics (`error`, raw bodies, stack, unknown keys) are never
 * copied; failed entries stay generic.
 */
const PUBLIC_QUOTE_NUMBER_FIELDS = [
  "fare",
  "distanceKm",
  "pickupEtaMinutes",
  "etaMinutes",
  "expiresAt",
] as const;
const PUBLIC_QUOTE_STRING_FIELDS = ["quoteId", "source", "currency"] as const;

export function publicQuoteOutcomes(providers: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(providers)) return [];
  const safe: Array<Record<string, unknown>> = [];
  for (const entry of providers) {
    if (!entry || typeof entry !== "object") continue;
    const source = entry as Record<string, unknown>;
    const provider = source.provider;
    const outcome = source.outcome;
    if (typeof provider !== "string" || !provider) continue;
    if (typeof outcome !== "string" || !outcome) continue;
    if (outcome !== "ok") {
      safe.push({ provider, outcome });
      continue;
    }
    const ok: Record<string, unknown> = { provider, outcome };
    for (const field of PUBLIC_QUOTE_NUMBER_FIELDS) {
      const value = source[field];
      if (typeof value === "number" && Number.isFinite(value)) ok[field] = value;
    }
    for (const field of PUBLIC_QUOTE_STRING_FIELDS) {
      const value = source[field];
      if (typeof value === "string" && value) ok[field] = value;
    }
    if (typeof source.etaEstimated === "boolean") ok.etaEstimated = source.etaEstimated;
    safe.push(ok);
  }
  return safe;
}

