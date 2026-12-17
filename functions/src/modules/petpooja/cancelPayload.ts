/**
 * The Petpooja "Update Order Status" (cancel) REQUEST BODY — one pure builder,
 * no imports, no Firestore, no config.
 *
 * Why it is its own file: the sandbox proof has to send the bytes the app sends,
 * not a hand-written lookalike. With no imports this module compiles on its own
 * (`tsc src/modules/petpooja/cancelPayload.ts`), so the probe script can load
 * the compiled builder and post exactly what production posts.
 *
 * Shape proven against the vendor sandbox on 2026-11-20
 * (`petpooja-sandbox-20261120/logs/02-update-order-status.json`):
 *   request  {app_key, app_secret, access_token, restID, orderID,
 *             clientorderID, cancelReason, status:"-1"}
 *   response {success:"1", message:"Order status updated successfully.",
 *             restID, clientOrderID, orderID, status:"-1"}
 */

/** Vendor `cancelReason` is free text; keep it short and PII-free. */
export const PETPOOJA_CANCEL_REASON_MAX_CHARS = 200;

/**
 * The reason that travels to the POS. Deliberately carries NO uid, name, phone
 * or free text typed by a customer: only the cancellation CLASS is sent.
 */
export function posCancelReasonText(reason?: string): string {
  const klass =
    reason === "staff_cancelled"
      ? "staff cancellation"
      : reason === "payment_not_completed"
        ? "payment not completed"
        : "customer cancellation";
  return `Order cancelled — ${klass} (Burgonomics)`.slice(
    0,
    PETPOOJA_CANCEL_REASON_MAX_CHARS
  );
}

export interface PosCancelRequestInput {
  /** OUR order id — the POS echoes it back as `clientOrderID`. */
  orderId: string;
  /** The POS's own id, when the vendor issued one. "" otherwise. */
  posOrderId?: string | null;
  /** `branches/{id}.petpoojaStoreId` — never the internal branch id. */
  restId: string;
  reason?: string;
  credentials: {
    appKey: string;
    appSecret: string;
    accessToken: string;
  };
}

/** Exactly the JSON body the outbound cancel POST carries. */
export function buildPosCancelRequestBody(
  input: PosCancelRequestInput
): Record<string, string> {
  return {
    app_key: input.credentials.appKey,
    app_secret: input.credentials.appSecret,
    access_token: input.credentials.accessToken,
    restID: input.restId,
    orderID: input.posOrderId ? String(input.posOrderId) : "",
    clientorderID: input.orderId,
    cancelReason: posCancelReasonText(input.reason),
    status: "-1",
  };
}

export interface PosCancelAck {
  ok: boolean;
  /** Vendor message, bounded — for the audit trail only. */
  message: string;
  /** Echoed POS order id, when the vendor returns one. */
  posOrderId: string;
  /** Echoed client reference (OUR order id), "" when the vendor omits it. */
  clientOrderId: string;
  /** Echoed outlet code, "" when the vendor omits it. */
  restId: string;
  /**
   * Vendor error/refusal code preserved for audit when the body carried one
   * (`errorCode` preferred over `code`), sanitized and bounded. Never a
   * credentials value; kept so a refusal/non-OK answer is not discarded.
   */
  vendorCode?: string;
  /**
   * True when the body contradicts ITSELF deterministically (a success claim
   * vetoed by a failure code/status, or a refusal carrying a success status).
   * The caller routes these to `manual_required` + an immediate alert instead
   * of burning the retry budget re-POSTing into the same contradiction.
   */
  contradictory?: boolean;
}

/** A non-empty string form of an echoed vendor field, or "" when absent. */
function echoedField(value: any): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

/**
 * A vendor token safe to interpolate into an audit message: control chars
 * (CR/LF included) stripped, bounded to ~32 chars. Vendor echoes are
 * untrusted text — they must not forge log lines or bloat the order doc.
 */
function sanitizedAckToken(value: any): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim()
    .slice(0, 32);
}

/**
 * Leading-integer form of a vendor `code` field, or NaN when absent/non-numeric:
 * `500`, `"500"`, `" 500 "` and `"409 Conflict"` all parse; `"GN_105"` does not.
 */
function leadingIntAckCode(value: any): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === "string") {
    const match = value.trim().match(/^-?\d+/);
    return match ? Number.parseInt(match[0], 10) : Number.NaN;
  }
  return Number.NaN;
}

/** True when a vendor field is present (neither absent nor null). */
function ackFieldPresent(value: any): boolean {
  return value !== undefined && value !== null;
}

/**
 * Read an `update_order_status` response body.
 *
 * Success is `success:"1"` / 1 / true (the documented shape, proven in the
 * sandbox). A body that ALSO says success "0"/0/false is a contradiction and is
 * NOT an acceptance — the same rule the KOT ack applies.
 *
 * The echoed ids are carried out verbatim (empty when absent) so the caller can
 * bind the acknowledgement to the ticket it actually sent: the vendor echoes ids
 * without validating them, so `success:"1"` alone proves nothing.
 *
 * A success-claimed ack is still VETOED when it carries failure indicators —
 * the same veto the KOT ack applies (`kotAckIdentityProblem` in orderPush.ts):
 *   - ANY present `errorCode` whose trimmed value is not "", "0" or 0 — the
 *     vendor's real codes are non-numeric (`"GN_105"`), so a numeric-only
 *     check (`Number(...) >= 400`) silently let them through;
 *   - a `code` that parses (numeric, numeric-string, or leading-integer
 *     forms like `"409 Conflict"`) to >= 400;
 *   - an ALLOWLIST on `status`: the documented cancel echo is `"-1"` (or no
 *     status at all). Any other non-empty status — "success", "5", "0",
 *     "rejected", "failure", … — contradicts the success claim.
 * Vetoes (and the refusal-with-success-status case) are flagged
 * `contradictory: true` so the caller parks them for a human immediately
 * instead of retrying a deterministic contradiction. This reader neither
 * requires nor trusts an echoed `clientOrderID` — identity proof stays with
 * the caller, which never accepts the client echo as proof a ticket closed.
 */
export function readPosCancelAck(body: any): PosCancelAck {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      message: "unreadable acknowledgement body",
      posOrderId: "",
      clientOrderId: "",
      restId: "",
    };
  }
  const message =
    typeof body.message === "string" ? body.message.slice(0, 200) : "";
  const posOrderId = echoedField(body.orderID);
  const clientOrderId = echoedField(body.clientOrderID);
  const restId = echoedField(body.restID);
  // Preserve the vendor's refusal code in the ack rather than discarding it
  // after building the message: `errorCode` is the real refusal channel (its
  // codes are often non-numeric like "GN_105"), `code` is the fallback.
  let vendorCode = "";
  if (ackFieldPresent(body.errorCode)) {
    const token = String(body.errorCode).trim();
    if (token !== "" && token !== "0") vendorCode = sanitizedAckToken(body.errorCode);
  }
  if (!vendorCode && ackFieldPresent(body.code)) {
    const token = String(body.code).trim();
    if (token !== "" && token !== "0" && token !== "200") {
      vendorCode = sanitizedAckToken(body.code);
    }
  }
  const vendorCodeField = vendorCode ? { vendorCode } : {};
  const statusKey = echoedField(body.status).toLowerCase();
  const negative =
    body.success === "0" || body.success === 0 || body.success === false;
  // Official update_order_status response signals success as success:"1"/1/true.
  // A bare status:"success" is NOT an acceptance here: the vendor uses that
  // field on other callbacks, and accepting it let a status/menu-shaped body
  // mark the ticket cancelled and stop the retry worker. Unknown shapes stay
  // unacknowledged so the caller retries or parks instead of losing the ticket.
  const positive =
    body.success === "1" || body.success === 1 || body.success === true;
  if (negative && statusKey === "success") {
    return {
      ok: false,
      message: "contradictory acknowledgement (refusal with a success status)",
      posOrderId,
      clientOrderId,
      restId,
      ...vendorCodeField,
      contradictory: true,
    };
  }
  if (negative)
    return {
      ok: false,
      message: message || "vendor refusal",
      posOrderId,
      clientOrderId,
      restId,
      ...vendorCodeField,
    };
  if (!positive) {
    return {
      ok: false,
      message: message || "no recognised acknowledgement",
      posOrderId,
      clientOrderId,
      restId,
      ...vendorCodeField,
    };
  }
  // Failure-indicator veto (only a success-claimed ack is vetoed; a refusal
  // keeps the handling above): a failure code or a contradictory status
  // alongside the success flag proves nothing about this ticket.
  //
  // `errorCode` first, and as a PRESENCE check rather than a numeric one:
  // the vendor's real error codes are strings like "GN_105", for which
  // Number(...) is NaN and a >= 400 test silently passes. Only an absent /
  // empty / zero errorCode is compatible with a success claim.
  if (ackFieldPresent(body.errorCode)) {
    const errorCodeToken = String(body.errorCode).trim();
    if (errorCodeToken !== "" && errorCodeToken !== "0") {
      return {
        ok: false,
        message: `contradictory acknowledgement (success flag with errorCode ${sanitizedAckToken(body.errorCode)})`,
        posOrderId,
        clientOrderId,
        restId,
        contradictory: true,
      };
    }
  }
  // `code` keeps the numeric threshold, extended to leading-integer forms
  // ("409 Conflict") that a plain Number(...) also reads as NaN.
  const numericCode = leadingIntAckCode(body.code);
  if (Number.isFinite(numericCode) && numericCode >= 400) {
    return {
      ok: false,
      message: `contradictory acknowledgement (success flag with code ${numericCode})`,
      posOrderId,
      clientOrderId,
      restId,
      ...vendorCodeField,
      contradictory: true,
    };
  }
  // Status ALLOWLIST: only the documented cancel echo ("-1", or no status)
  // may accompany a success claim. Every other non-empty status — alphabetic
  // ("success"/"error"/"failed"/"rejected"/"failure") or numeric ("5", "0")
  // — is a contradiction, not an acceptance.
  const statusToken = echoedField(body.status);
  if (statusToken !== "" && statusToken !== "-1") {
    return {
      ok: false,
      message: `contradictory acknowledgement (success flag with status "${sanitizedAckToken(body.status)}")`,
      posOrderId,
      clientOrderId,
      restId,
      ...vendorCodeField,
      contradictory: true,
    };
  }
  return { ok: true, message, posOrderId, clientOrderId, restId, ...vendorCodeField };
}
