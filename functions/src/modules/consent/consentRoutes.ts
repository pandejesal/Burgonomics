import type { Express } from "express";
import { z } from "zod";
import {
  requireAuth,
  type AuthenticatedRequest,
} from "../../core/middleware";
import { respondRouteError } from "../../core/httpErrors";
import {
  CONSENT_PURPOSES,
  ConsentError,
  readConsentState,
  recordConsent,
} from "./consent";

const recordSchema = z.object({
  purpose: z.enum([...CONSENT_PURPOSES]),
  granted: z.boolean(),
  noticeVersion: z.string().trim().min(1).max(64).optional(),
  method: z.string().trim().min(1).max(64).optional(),
});

/**
 * DPDP consent routes. Both require a verified Firebase ID token; the uid comes
 * from that token, never from the request body, so one customer cannot write a
 * consent decision onto another account.
 */
export function registerConsentRoutes(app: Express): void {
  app.post("/consent/record", requireAuth, (req, res) => {
    const parsed = recordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: "INVALID_CONSENT",
        error: "Send a known purpose and an explicit true/false decision.",
      });
      return;
    }

    const uid = (req as AuthenticatedRequest).user?.uid;
    if (!uid) {
      res.status(401).json({ code: "UNAUTHORIZED", error: "Unauthorized" });
      return;
    }

    void recordConsent({ uid, ...parsed.data })
      .then((consent) => {
        res.status(200).json({ consent });
      })
      .catch((error: unknown) => {
        if (error instanceof ConsentError) {
          res.status(error.statusCode).json({ code: error.code, error: error.message });
          return;
        }
        respondRouteError(res, error, 500, {
          scope: "consent/record",
          message: "Failed to record consent",
          code: "CONSENT_RECORD_FAILED",
        });
      });
  });

  app.get("/consent/state", requireAuth, (req, res) => {
    const uid = (req as AuthenticatedRequest).user?.uid;
    if (!uid) {
      res.status(401).json({ code: "UNAUTHORIZED", error: "Unauthorized" });
      return;
    }

    void readConsentState(uid)
      .then((state) => {
        res.status(200).json(state);
      })
      .catch((error: unknown) => {
        if (error instanceof ConsentError) {
          res.status(error.statusCode).json({ code: error.code, error: error.message });
          return;
        }
        respondRouteError(res, error, 500, {
          scope: "consent/state",
          message: "Failed to read consent state",
          code: "CONSENT_READ_FAILED",
        });
      });
  });
}
