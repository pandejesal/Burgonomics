import * as crypto from "crypto";
import type { Express } from "express";
import { FieldValue } from "firebase-admin/firestore";
import {
  requireAuth,
  type AuthenticatedRequest,
} from "../../core/middleware";
import { respondRouteError } from "../../core/httpErrors";
import {
  franchiseLeadSchema,
  validateBody,
} from "../../core/validation";

const FRANCHISE_LEADS_COLLECTION = "franchise_leads";

/**
 * Derive a deterministic document id for a retry-safe franchise submission.
 * Hashing `uid:key` keeps two accounts' identical client keys separate and
 * avoids embedding the raw customer uid in the returned reference id.
 */
export function deriveFranchiseLeadId(
  uid: string,
  idempotencyKey?: string,
): string {
  if (idempotencyKey) {
    const digest = crypto
      .createHash("sha256")
      .update(`${uid}:${idempotencyKey}`)
      .digest("hex")
      .slice(0, 24);
    return `fl_${digest}`;
  }
  return `fl_${crypto.randomBytes(12).toString("hex")}`;
}

/**
 * Customer-facing franchise-lead intake (`POST /franchise/leads`).
 *
 * Requires a verified Firebase ID token, validates the body with
 * `franchiseLeadSchema`, and fails closed if `req.body.customerId` does not
 * equal `req.user.uid` (no victim-id stamping at the API layer). `status`,
 * `requestId`, `createdAt`, and `updatedAt` are always server-assigned.
 */
export function registerFranchiseLeadRoutes(app: Express): void {
  app.post(
    "/franchise/leads",
    requireAuth,
    validateBody(franchiseLeadSchema),
    async (req: AuthenticatedRequest, res) => {
      try {
        const uid = req.user?.uid;
        if (!uid) {
          res.status(401).json({ code: "UNAUTHORIZED", error: "Sign in required" });
          return;
        }

        const { customerId, name, phone, city, message, idempotencyKey } = req.body as {
          customerId: string;
          name: string;
          phone: string;
          city: string;
          message?: string;
          idempotencyKey?: string;
        };

        if (customerId !== uid) {
          res.status(403).json({
            code: "FRANCHISE_CUSTOMER_MISMATCH",
            error: "You can only submit a franchise enquiry for your own account.",
          });
          return;
        }

        const normalizedMessage = message && message.length > 0 ? message : undefined;
        const id = deriveFranchiseLeadId(uid, idempotencyKey);
        const { db } = await import("../../core/firebase");
        const leadRef = db.collection(FRANCHISE_LEADS_COLLECTION).doc(id);

        const leadDoc = {
          id,
          requestId: id,
          customerId: uid,
          name,
          phone,
          city,
          ...(normalizedMessage !== undefined ? { message: normalizedMessage } : {}),
          status: "new" as const,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };

        if (idempotencyKey) {
          const checkReplay = (
            existing: Record<string, unknown>,
          ): { conflict: true } | { conflict: false; status: string } => {
            const samePayload =
              existing.customerId === uid &&
              String(existing.name ?? "") === name &&
              String(existing.phone ?? "") === phone &&
              String(existing.city ?? "") === city &&
              String(existing.message ?? "") === (normalizedMessage ?? "");
            if (!samePayload) return { conflict: true };
            return {
              conflict: false,
              status: typeof existing.status === "string" ? existing.status : "new",
            };
          };

          const hasTransaction = typeof (db as any).runTransaction === "function";
          let outcome:
            | { kind: "created" }
            | { kind: "replay"; status: string }
            | { kind: "conflict" };

          if (hasTransaction) {
            outcome = await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
              const snap = await tx.get(leadRef);
              if (snap.exists) {
                const replay = checkReplay((snap.data() || {}) as Record<string, unknown>);
                return replay.conflict
                  ? { kind: "conflict" as const }
                  : { kind: "replay" as const, status: replay.status };
              }
              tx.set(leadRef, leadDoc);
              return { kind: "created" as const };
            });
          } else {
            const snap = await leadRef.get();
            if (snap.exists) {
              const replay = checkReplay((snap.data() || {}) as Record<string, unknown>);
              outcome = replay.conflict
                ? { kind: "conflict" }
                : { kind: "replay", status: replay.status };
            } else {
              await leadRef.set(leadDoc);
              outcome = { kind: "created" };
            }
          }

          if (outcome.kind === "conflict") {
            res.status(409).json({
              code: "IDEMPOTENCY_CONFLICT",
              error: "That idempotency key was already used for a different franchise enquiry.",
            });
            return;
          }
          if (outcome.kind === "replay") {
            res.status(201).json({
              id,
              requestId: id,
              status: outcome.status,
              idempotentReplay: true,
            });
            return;
          }
        } else {
          await leadRef.set(leadDoc);
        }

        res.status(201).json({
          id,
          requestId: id,
          status: "new",
        });
      } catch (err: unknown) {
        respondRouteError(res, err, 500, {
          scope: "franchise/leads",
          message: "Could not submit your franchise enquiry. Please try again.",
          code: "FRANCHISE_LEAD_WRITE_FAILED",
        });
      }
    },
  );
}
