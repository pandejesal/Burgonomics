import * as crypto from "crypto";
import type { Express, Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { FieldValue } from "firebase-admin/firestore";
import {
  requireAuth,
  type AuthenticatedRequest,
} from "../../core/middleware";
import { resolveClientAddress } from "../../core/clientAddress";
import { respondRouteError } from "../../core/httpErrors";
import {
  franchiseLeadSchema,
  validateBody,
} from "../../core/validation";

const FRANCHISE_LEADS_COLLECTION = "franchise_leads";
const FRANCHISE_LEAD_QUOTA_COLLECTION = "franchise_lead_quota";

/** Maximum distinct new franchise applications a single uid may create per IST day. */
export const FRANCHISE_LEAD_DAILY_LIMIT = 10;

const FRANCHISE_LEAD_RATE_LIMIT_MESSAGE =
  "Too many franchise applications submitted today. Please try again tomorrow or contact us directly.";

/** IST calendar day (`YYYY-MM-DD`) for a UTC epoch timestamp. */
export function franchiseLeadIstDayKey(nowMs: number = Date.now()): string {
  const IST_OFFSET_MS = 5.5 * 3600_000;
  return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Per-instance burst defence keyed by verified uid (falling back to client IP). */
export const franchiseLeadBurstLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Too many franchise applications, please try again later",
    code: "RATE_LIMITED",
  },
  keyGenerator: (req: Request) => {
    const uid = (req as AuthenticatedRequest).user?.uid;
    if (typeof uid === "string" && uid) return `franchise-leads:uid:${uid}`;
    const ip = ipKeyGenerator(
      resolveClientAddress(req.headers["x-forwarded-for"], req.socket?.remoteAddress),
    );
    return `franchise-leads:ip:${ip}`;
  },
  validate: { forwardedHeader: false },
});

interface QuotaData {
  dayKey?: unknown;
  count?: unknown;
}

/**
 * Atomically consume one unit of the caller's IST-day quota.
 * Reads before writes; throws a 429 refusal before any write when exhausted.
 */
async function consumeDailyQuota(
  dayKey: string,
  getQuota: () => Promise<{ exists: boolean; data: () => unknown }>,
  setQuota: (data: { dayKey: string; count: number }) => unknown | Promise<unknown>,
): Promise<void> {
  const snap = await getQuota();
  const raw = (snap.exists ? (snap.data() as QuotaData | undefined) : undefined) ?? {};
  const count = raw.dayKey === dayKey && typeof raw.count === "number" ? raw.count : 0;
  if (count >= FRANCHISE_LEAD_DAILY_LIMIT) {
    const err = new Error(FRANCHISE_LEAD_RATE_LIMIT_MESSAGE) as Error & {
      statusCode: number;
      code: string;
    };
    err.statusCode = 429;
    err.code = "FRANCHISE_LEAD_RATE_LIMITED";
    throw err;
  }
  await setQuota({ dayKey, count: count + 1 });
}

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
    franchiseLeadBurstLimiter,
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
        const quotaRef = db.collection(FRANCHISE_LEAD_QUOTA_COLLECTION).doc(uid);
        const dayKey = franchiseLeadIstDayKey(Date.now());
        const hasTransaction = typeof (db as any).runTransaction === "function";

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
              await consumeDailyQuota(
                dayKey,
                () => tx.get(quotaRef),
                (quotaDoc) => tx.set(quotaRef, quotaDoc),
              );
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
              await consumeDailyQuota(
                dayKey,
                () => quotaRef.get(),
                (quotaDoc) => quotaRef.set(quotaDoc),
              );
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
          if (hasTransaction) {
            await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
              await consumeDailyQuota(
                dayKey,
                () => tx.get(quotaRef),
                (quotaDoc) => tx.set(quotaRef, quotaDoc),
              );
              tx.set(leadRef, leadDoc);
            });
          } else {
            await consumeDailyQuota(
              dayKey,
              () => quotaRef.get(),
              (quotaDoc) => quotaRef.set(quotaDoc),
            );
            await leadRef.set(leadDoc);
          }
        }

        res.status(201).json({
          id,
          requestId: id,
          status: "new",
        });
      } catch (err: unknown) {
        const rateLimitErr = err as { statusCode?: unknown; code?: unknown; message?: unknown } | null;
        if (rateLimitErr?.statusCode === 429 && rateLimitErr.code === "FRANCHISE_LEAD_RATE_LIMITED") {
          res.status(429).json({
            error:
              typeof rateLimitErr.message === "string"
                ? rateLimitErr.message
                : FRANCHISE_LEAD_RATE_LIMIT_MESSAGE,
            code: "FRANCHISE_LEAD_RATE_LIMITED",
          });
          return;
        }
        respondRouteError(res, err, 500, {
          scope: "franchise/leads",
          message: "Could not submit your franchise enquiry. Please try again.",
          code: "FRANCHISE_LEAD_WRITE_FAILED",
        });
      }
    },
  );
}
