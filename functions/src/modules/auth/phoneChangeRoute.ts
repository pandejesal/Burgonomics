import type { Express, RequestHandler } from "express";
import { requireAuth, type AuthenticatedRequest } from "../../core/middleware";
import { respondRouteError } from "../../core/httpErrors";
import {
  phoneChangeConfirmSchema,
  phoneChangeRequestSchema,
  validateBody,
} from "../../core/validation";
import {
  confirmVerifiedPhoneChange,
  requestPhoneChangeChallenge,
} from "./phoneChange";

function preserveTypedPhoneChangeStatus(err: unknown): number {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === "number" && Number.isFinite(status)) {
    if ((status >= 400 && status < 500) || status === 503) {
      return status;
    }
  }
  return 500;
}

/**
 * Customer phone-number change HTTP routes (P-69).
 *
 * - `POST /auth/phoneChange/request`: fail-closed OTP-challenge seam while no
 *   server-side SMS vendor / DLT template is configured (always `503`).
 * - `POST /auth/phoneChange/confirm`: idempotent, atomically audited sync
 *   requiring BOTH a fresh Firebase ID token (`auth_time` <= 5 min) AND the
 *   authoritative Firebase Auth record to agree on the verified `newPhone`.
 */
export function registerPhoneChangeRoutes(
  app: Express,
  limiter?: RequestHandler,
): void {
  const guardChain: RequestHandler[] = limiter
    ? [requireAuth, limiter]
    : [requireAuth];

  app.post(
    "/auth/phoneChange/request",
    ...guardChain,
    validateBody(phoneChangeRequestSchema),
    async (req: AuthenticatedRequest, res) => {
      try {
        await requestPhoneChangeChallenge({
          uid: req.user?.uid,
          tokenPhoneNumber: (req.user as { phone_number?: unknown } | undefined)?.phone_number,
          authTimeSeconds: (req.user as { auth_time?: unknown } | undefined)?.auth_time,
          newPhone: req.body.newPhone,
        });
      } catch (err: unknown) {
        const status = preserveTypedPhoneChangeStatus(err);
        const code =
          status !== 500 && typeof (err as { code?: unknown } | null)?.code === "string"
            ? ((err as { code: string }).code)
            : "PHONE_CHANGE_REQUEST_FAILED";
        respondRouteError(res, err, status, {
          scope: "auth/phoneChange/request",
          message: "Could not start phone-number verification.",
          code,
          extra: status !== 500 ? { code } : undefined,
          opaqueWhenUntyped: true,
        });
      }
    },
  );

  app.post(
    "/auth/phoneChange/confirm",
    ...guardChain,
    validateBody(phoneChangeConfirmSchema),
    async (req: AuthenticatedRequest, res) => {
      try {
        const result = await confirmVerifiedPhoneChange({
          uid: req.user?.uid,
          tokenPhoneNumber: (req.user as { phone_number?: unknown } | undefined)?.phone_number,
          authTimeSeconds: (req.user as { auth_time?: unknown } | undefined)?.auth_time,
          actorEmail: (req.user as { email?: unknown } | undefined)?.email,
          actorEmailVerified: (req.user as { email_verified?: unknown } | undefined)?.email_verified,
          newPhone: req.body.newPhone,
          idempotencyKey: req.body.idempotencyKey,
        });
        res.status(200).json(result);
      } catch (err: unknown) {
        const status = preserveTypedPhoneChangeStatus(err);
        const code =
          status !== 500 && typeof (err as { code?: unknown } | null)?.code === "string"
            ? ((err as { code: string }).code)
            : "PHONE_CHANGE_CONFIRM_FAILED";
        respondRouteError(res, err, status, {
          scope: "auth/phoneChange/confirm",
          message: "Could not update your phone number.",
          code,
          extra: status !== 500 ? { code } : undefined,
          opaqueWhenUntyped: true,
        });
      }
    },
  );
}
