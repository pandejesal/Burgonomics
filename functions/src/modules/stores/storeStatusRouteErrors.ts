import { opaqueErrorBody } from "../../core/httpErrors";

/**
 * Scoped mapping for POST /stores/setOperatingStatus only.
 *
 * The service authors two storefront refusals (ambiguous/not linked) and uses
 * the standard `Unauthorized`/`Forbidden` denial prefixes. Those messages are
 * the client contract. A Firestore/provider crash, or any other unexpected
 * throw, is a 500 with fixed wording: the raw text never reaches the caller.
 */
export interface OperatingStatusErrorResponse {
  status: number;
  body: { error: string; code?: string };
}

const AUTHORED_MESSAGES = [
  "This outlet resolves to more than one storefront",
  "This outlet is not linked to a storefront",
] as const;

function isAuthoredRefusal(err: any): boolean {
  const message = typeof err?.message === "string" ? err.message : "";
  return (
    message.startsWith("Unauthorized") ||
    message.startsWith("Forbidden") ||
    AUTHORED_MESSAGES.some((literal) => message.startsWith(literal))
  );
}

export function operatingStatusErrorResponse(err: any): OperatingStatusErrorResponse {
  const message = typeof err?.message === "string" ? err.message : "";
  if (!isAuthoredRefusal(err)) {
    return {
      status: 500,
      body: opaqueErrorBody(
        "stores/setOperatingStatus",
        err,
        "Store status could not be changed",
        "STORE_STATUS_UPDATE_FAILED"
      ),
    };
  }

  const status = message.startsWith("Unauthorized")
    ? 401
    : message.startsWith("Forbidden")
      ? 403
      : 409;
  const code =
    status === 403
      ? "BRANCH_FORBIDDEN"
      : status === 401
        ? "UNAUTHORIZED"
        : message.startsWith(AUTHORED_MESSAGES[0])
          ? "STOREFRONT_AMBIGUOUS"
          : "STOREFRONT_NOT_LINKED";
  return { status, body: { code, error: message } };
}
