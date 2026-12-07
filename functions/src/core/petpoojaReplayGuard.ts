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
 * collection grows by one small doc per distinct callback; an expired claim is
 * also reclaimed on the duplicate path, so a missing policy does not turn a
 * legitimate repeat into a permanent 409.
 *
 * A handler that answers a retryable status (>=500 — e.g. the stock webhook's
 * deliberate 503) releases its claim on `finish`, so the vendor's redelivery
 * can actually re-run the handler. A claim is NOT released for a response that
 * ends early (client abort): the handler's outcome is unknown and deleting
 * blindly could apply a partially applied callback twice.
 */
export const PETPOOJA_REPLAY_COLLECTION = "petpooja_webhook_replays";
const REPLAY_TTL_MS = 30 * 60 * 1000;
const MAX_SKEW_MS = 5 * 60 * 1000;

const EVENT_HEADERS = ["x-petpooja-event-id", "x-petpooja-event", "x-event-id"];
const TIMESTAMP_HEADERS = ["x-petpooja-timestamp", "x-timestamp", "x-request-timestamp"];
const RETRYABLE_STATUS_MIN = 500;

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

function isAlreadyExistsError(err: unknown): boolean {
  const error = err as { code?: unknown; message?: unknown } | null;
  const code = String(error?.code ?? "");
  return (
    code === "ALREADY_EXISTS" ||
    code === "6" ||
    /already exists/i.test(String(error?.message ?? ""))
  );
}

/** Firestore returns a Timestamp; mocks/older docs may carry a Date, number or ISO string. */
function expiryTimeMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  const timestamp = value as { toDate?: () => Date } | null;
  if (timestamp && typeof timestamp.toDate === "function") {
    const date = timestamp.toDate();
    return date instanceof Date && !Number.isNaN(date.getTime()) ? date.getTime() : null;
  }
  return null;
}

/**
 * Reclaim an expired (or concurrently removed) claim so the caller can retry
 * the atomic create exactly once. Missing/unreadable expiry is NOT proof of
 * expiry — keep the duplicate verdict in that case (fail closed).
 */
async function releaseExpiredClaim(key: string): Promise<boolean> {
  const ref = db.collection(PETPOOJA_REPLAY_COLLECTION).doc(key);
  try {
    const snapshot = await ref.get();
    if (!snapshot.exists) return true;
    const expiresAt = expiryTimeMs(snapshot.data()?.expiresAt);
    if (expiresAt === null || expiresAt > Date.now()) return false;
    await ref.delete();
    return true;
  } catch (err: any) {
    console.warn(
      "[Petpooja Replay Guard] could not evaluate expired claim (keeping duplicate verdict):",
      err?.message || err
    );
    return false;
  }
}

/**
 * A retryable answer is a request for the vendor to resend the SAME body. The
 * claim was taken before the handler ran, so it must be released once the
 * response really finishes; otherwise the redelivery 409s and the handler never
 * gets a second chance. An early `close` (aborted response) keeps the claim.
 */
function watchForRetryableFinish(res: Response, key: string): void {
  // Lightweight response stubs in unit tests need not be full EventEmitters.
  if (typeof (res as any).once !== "function") return;
  let finished = false;
  (res as any).once("finish", () => {
    finished = true;
    const status = Number(res.statusCode);
    if (!Number.isFinite(status) || status < RETRYABLE_STATUS_MIN) return;
    void db
      .collection(PETPOOJA_REPLAY_COLLECTION)
      .doc(key)
      .delete()
      .then(
        () => console.log(`[Petpooja Replay Guard] released claim after ${status} response`),
        (err: any) =>
          console.error(
            "[Petpooja Replay Guard] failed to release retryable claim:",
            err?.message || err
          )
      );
  });
  (res as any).once("close", () => {
    if (!finished) {
      console.warn(
        `[Petpooja Replay Guard] response closed before finish — claim kept (key=${key})`
      );
    }
  });
}

function refuseDuplicate(res: Response): void {
  res.status(409).json({
    error: "Duplicate Petpooja webhook — replay refused",
    code: "REPLAY_DETECTED",
  });
}

async function claimReplay(
  req: Request,
  res: Response,
  data: Record<string, unknown>,
  replayGuard: ReplayGuard
): Promise<void> {
  const key = String(data.replayKey);
  await db.collection(PETPOOJA_REPLAY_COLLECTION).doc(key).create(data);
  (req as any).petpoojaReplayKey = key;
  (req as any).petpoojaReplayGuard = replayGuard;
  watchForRetryableFinish(res, key);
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

    const claim: Record<string, unknown> = {
      replayKey: key,
      endpoint: String(req.path || req.originalUrl || "").split("?")[0] || null,
      eventHeader,
      timestampHeader,
      replayGuard,
      receivedAt: FieldValue.serverTimestamp(),
      expiresAt: new Date(Date.now() + REPLAY_TTL_MS),
    };

    try {
      await claimReplay(req, res, claim, replayGuard);
    } catch (err: unknown) {
      if (!isAlreadyExistsError(err)) throw err;
      // Maybe the TTL policy never ran: reclaim a genuinely expired key and
      // retry the atomic create once. An active key stays a hard 409.
      if (!(await releaseExpiredClaim(key))) {
        refuseDuplicate(res);
        return;
      }
      try {
        await claimReplay(req, res, claim, replayGuard);
      } catch (retryErr: unknown) {
        // Another invocation won the re-claimed key — it owns the delivery.
        if (!isAlreadyExistsError(retryErr)) throw retryErr;
        refuseDuplicate(res);
        return;
      }
    }
    next();
  } catch (err: any) {
    console.error("[Petpooja Replay Guard] dedup store unavailable:", err?.message || err);
    res.status(503).json({
      error: "Petpooja replay guard unavailable — callback not applied",
      code: "REPLAY_STORE_UNAVAILABLE",
    });
  }
}
