import { createHash } from "crypto";
import { NextFunction, Request, Response } from "express";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "./firebase";

/**
 * Defence-in-depth for Petpooja inbound callbacks. The bearer gate proves WHO
 * called; this gate proves the SAME delivery is not applied twice. Petpooja
 * sends no event id, so the key is the hash of the raw body plus whichever
 * event/timestamp headers the deployment supplies. A durable Firestore doc
 * makes the decision survive function restarts and concurrent invocations;
 * `create()` is atomic, so two deliveries of one body cannot both pass.
 *
 * The vendor's live callbacks are HEADER-LESS today. Freshness is enforced when
 * a timestamp header exists and a missing timestamp is recorded as
 * `timestamp_absent` (body-hash dedup still applies). Hard-failing on absence
 * is opt-in with PETPOOJA_REQUIRE_REPLAY_HEADERS=true.
 *
 * Ops: create a Firestore TTL policy on `petpooja_webhook_replays.expiresAt`
 * so accepted keys age out after the dedup window. Until the policy exists the
 * collection grows by one small doc per distinct callback.
 */
export const PETPOOJA_REPLAY_COLLECTION = "petpooja_webhook_replays";
const REPLAY_TTL_MS = 30 * 60 * 1000;
const MAX_SKEW_MS = 5 * 60 * 1000;

const EVENT_HEADERS = ["x-petpooja-event-id", "x-petpooja-event", "x-event-id"];
const TIMESTAMP_HEADERS = ["x-petpooja-timestamp", "x-timestamp", "x-request-timestamp"];

type ReplayGuard = "timestamp_present" | "timestamp_absent";

export interface PetpoojaReplayKey {
  key: string;
  eventHeader: string | null;
  timestampHeader: string | null;
  replayGuard: ReplayGuard;
}

function firstHeader(req: Request, names: string[]): string | null {
  for (const name of names) {
    const raw = req.headers?.[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/** Epoch seconds, epoch milliseconds or an ISO date; null means unparseable. */
export function parseReplayTimestamp(raw: string): number | null {
  if (/^\d+$/.test(raw)) {
    const value = Number(raw);
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Pure key derivation — exported so the contract is unit-testable. */
export function petpoojaReplayKey(req: Request): PetpoojaReplayKey {
  const captured = (req as any).rawBody;
  const rawBody = Buffer.isBuffer(captured)
    ? captured.toString("utf8")
    : typeof captured === "string"
      ? captured
      : JSON.stringify(req.body ?? null);
  const eventHeader = firstHeader(req, EVENT_HEADERS);
  const timestampHeader = firstHeader(req, TIMESTAMP_HEADERS);
  // Length-safe encoding: a body containing newlines cannot forge a different
  // header tuple with the same concatenated digest input.
  const digest = createHash("sha256")
    .update(JSON.stringify([rawBody, eventHeader, timestampHeader]))
    .digest("hex");
  return {
    key: `pwr_${digest}`,
    eventHeader,
    timestampHeader,
    replayGuard: timestampHeader ? "timestamp_present" : "timestamp_absent",
  };
}

/**
 * Express middleware — mounted AFTER `verifyPetpoojaAuth` on every write route.
 * 401 on a stale/missing-when-required timestamp; 409 on an exact duplicate;
 * 503 when the durable dedup store cannot be read/written (fail closed, let
 * Petpooja retry instead of applying an unrecorded state change).
 */
export async function guardPetpoojaReplay(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  // The documented bare `{restID}` Get Store Status read is credential-less and
  // read-only; deduping it would turn a harmless repeat poll into a 409.
  if ((req as any).petpoojaAuthenticated === false) {
    (req as any).petpoojaReplayGuard = "read_only_skip";
    next();
    return;
  }

  try {
    const { key, eventHeader, timestampHeader, replayGuard } = petpoojaReplayKey(req);
    if (process.env.PETPOOJA_REQUIRE_REPLAY_HEADERS === "true" && !timestampHeader) {
      res.status(401).json({
        error: "Unauthorized: Petpooja replay headers are required",
        code: "REPLAY_HEADERS_REQUIRED",
      });
      return;
    }
    if (timestampHeader) {
      const timestamp = parseReplayTimestamp(timestampHeader);
      if (timestamp === null || Math.abs(Date.now() - timestamp) > MAX_SKEW_MS) {
        res.status(401).json({
          error: "Unauthorized: Petpooja callback timestamp outside the ±5 minute window",
          code: "STALE_REPLAY_TIMESTAMP",
        });
        return;
      }
    }

    await db.collection(PETPOOJA_REPLAY_COLLECTION).doc(key).create({
      replayKey: key,
      endpoint: String(req.path || req.originalUrl || "").split("?")[0] || null,
      eventHeader,
      timestampHeader,
      replayGuard,
      receivedAt: FieldValue.serverTimestamp(),
      expiresAt: new Date(Date.now() + REPLAY_TTL_MS),
    });
    (req as any).petpoojaReplayKey = key;
    (req as any).petpoojaReplayGuard = replayGuard;
    next();
  } catch (err: any) {
    const code = String(err?.code ?? "");
    if (code === "ALREADY_EXISTS" || code === "6" || /already exists/i.test(String(err?.message || ""))) {
      res.status(409).json({
        error: "Duplicate Petpooja webhook — replay refused",
        code: "REPLAY_DETECTED",
      });
      return;
    }
    console.error("[Petpooja Replay Guard] dedup store unavailable:", err?.message || err);
    res.status(503).json({
      error: "Petpooja replay guard unavailable — callback not applied",
      code: "REPLAY_STORE_UNAVAILABLE",
    });
  }
}
