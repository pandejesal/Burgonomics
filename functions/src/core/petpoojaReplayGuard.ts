import { createHash, randomUUID } from "crypto";
import { NextFunction, Request, Response } from "express";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "./firebase";
import {
  auditPetpoojaWebhook,
  extractPetpoojaWebhookRestId,
  looksLikePetpoojaStoreStatusRead,
  type PetpoojaWebhookEndpoint,
} from "../modules/petpooja/webhookAudit";

/**
 * Defence-in-depth for Petpooja inbound callbacks. The bearer gate proves WHO
 * called; this gate proves the SAME delivery is not applied twice. Petpooja
 * sends no event id, so the key is the hash of the RAW BODY ONLY. Event and
 * timestamp headers are deliberately excluded from the digest: they are
 * unsigned/regenerable per delivery, so hashing them would let a resent copy
 * mint a fresh key and bypass dedup. They are still recorded on the claim doc
 * for observability, and timestamp freshness is validated separately (below)
 * before any claim is taken. A durable Firestore doc makes the decision
 * survive function restarts and concurrent invocations; `create()` is atomic,
 * so two deliveries of one body cannot both pass.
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
 * Claim lifetime is split in two, conservatively aligned at 30 minutes for
 * now (the vendor retry contract is unconfirmed, handlers may run for
 * minutes): a `claimed` (in-flight) doc is bounded by `inFlightExpiresAt`,
 * while a `completed` doc is bounded by `expiresAt` (extended to completion
 * time + TTL on `finish`). The fields are separate so the in-flight bound can
 * be tightened later without touching completed-record retention or the TTL
 * policy field.
 *
 * Known tradeoff (raw-body-only key): a legitimately REPEATED identical
 * toggle inside the window is indistinguishable from a vendor redelivery —
 * Petpooja sends no event id and no signed timestamp, so there is no safe
 * way to tell them apart. Completed-claim dedup is therefore KEPT for every
 * mutating shape pending vendor retry semantics, with ONE exemption: the
 * read-only bare Get Store Status shape (see `looksLikePetpoojaStoreStatusRead`)
 * is skipped by shape, authenticated or not, because a repeat poll is a
 * normal read, not a redelivery.
 *
 * Every claim carries an owner nonce (`claimOwner`, a random UUID minted per
 * claim attempt). Release, completion and expired-claim reclaim are fenced
 * by that owner inside a Firestore transaction, so a late release from a
 * superseded invoker can never delete the fresh claim that replaced its own.
 * There is deliberately NO non-transactional fallback: if the transaction
 * cannot run, settlement fails closed (release/complete return false and the
 * claim is kept; reclaim returns false so the duplicate verdict stands)
 * A handler that answers a retryable status (>=500 — e.g. the stock webhook's
 * deliberate 503) releases its claim on `finish`, so the vendor's redelivery
 * can actually re-run the handler; the settlement promise is exposed on the
 * request (`petpoojaReplaySettlement`) for callers that can await it. A claim
 * is NOT released for a response that ends early (client abort): the
 * handler's outcome is unknown and deleting blindly could apply a partially
 * applied callback twice. Intercepting `res.json` to await the release before
 * sending was rejected: it would change that abort-before-finish contract and
 * delay every retryable response on store latency, so settlement stays on
 * `finish`, owner-fenced, with the response lifecycle untouched.
 */
export const PETPOOJA_REPLAY_COLLECTION = "petpooja_webhook_replays";
export const REPLAY_TTL_MS = 30 * 60 * 1000;
export const IN_FLIGHT_CLAIM_TTL_MS = REPLAY_TTL_MS;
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
  // A zone-less timestamp means IST (the vendor's clock), not the server's
  // local zone: pin +05:30 exactly like the dispatch webhook parser. Explicit
  // Z/offset strings never match this and go through Date.parse unchanged.
  const naiveIst =
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/.test(raw);
  const parsed = Date.parse(naiveIst ? `${raw.replace(" ", "T")}+05:30` : raw);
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
  // Dedup is based on the raw body alone. Event/timestamp headers are
  // unsigned and may be regenerated on every vendor redelivery; including
  // them would mint a new key for the same delivery and defeat the guard.
  // Freshness validation of the timestamp header happens separately in
  // `guardPetpoojaReplay`, before claiming.
  const digest = createHash("sha256").update(rawBody).digest("hex");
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
 * Is this stored claim past the lifetime that applies to its state? A
 * `claimed` (in-flight) doc is bounded by `inFlightExpiresAt`; a `completed`
 * doc only by the completed-record `expiresAt`. Legacy docs written before
 * the split carry neither `state` nor `inFlightExpiresAt` and fall back to
 * `expiresAt`, exactly as before. Missing/unreadable expiry is NOT proof of
 * expiry — keep the duplicate verdict in that case (fail closed).
 */
function isClaimReclaimable(data: any, nowMs: number): boolean {
  if (data?.state === "completed") {
    const expiresAt = expiryTimeMs(data.expiresAt);
    return expiresAt !== null && expiresAt <= nowMs;
  }
  const inFlightExpiresAt = expiryTimeMs(data?.inFlightExpiresAt);
  if (inFlightExpiresAt !== null) return inFlightExpiresAt <= nowMs;
  const expiresAt = expiryTimeMs(data?.expiresAt);
  return expiresAt !== null && expiresAt <= nowMs;
}

type ClaimSnapshot = { exists: boolean; data: () => any };

/**
 * Owner-fenced delete: removes the claim doc only if it still carries THIS
 * invocation's owner nonce. Runs the read+delete inside a transaction so a
 * concurrent reclaim-and-recreate (new owner) is observed on retry and left
 * untouched — a late release can never delete another invoker's fresh claim.
 * NO non-transactional fallback: if `runTransaction` is unavailable or the
 * transaction fails, the claim is KEPT (returns false) — a read-check-then-
 * delete outside the transaction would re-open exactly the race the owner
 * fence closes.
 */
async function releaseClaimIfOwner(key: string, owner: string): Promise<boolean> {
  const ref = db.collection(PETPOOJA_REPLAY_COLLECTION).doc(key);
  if (typeof (db as any).runTransaction !== "function") {
    console.warn(
      "[Petpooja Replay Guard] no runTransaction for fenced release — claim kept (key=" + key + ")"
    );
    return false;
  }
  try {
    return await (db as any).runTransaction(async (tx: any) => {
      const snapshot: ClaimSnapshot = await tx.get(ref);
      if (!snapshot.exists || snapshot.data()?.claimOwner !== owner) return false;
      tx.delete(ref);
      return true;
    });
  } catch (err: any) {
    console.warn(
      "[Petpooja Replay Guard] fenced release transaction failed — claim kept:",
      err?.message || err
    );
    return false;
  }
}

/**
 * Owner-fenced completion: on a non-retryable `finish`, stamp the claim
 * `completed` (extending the dedup window to finish time + TTL) — but only
 * if the doc is still ours. A superseded owner's late completion must not
 * rewrite the fresh claim that replaced it. NO non-transactional fallback:
 * a failed/unavailable transaction returns false and leaves the claim in
 * `claimed` state (bounded by the in-flight expiry), never an unguarded
 * read-check-then-update.
 */
async function completeClaimIfOwner(key: string, owner: string): Promise<boolean> {
  const ref = db.collection(PETPOOJA_REPLAY_COLLECTION).doc(key);
  const patch = {
    state: "completed",
    completedAt: new Date(),
    expiresAt: new Date(Date.now() + REPLAY_TTL_MS),
  };
  if (typeof (db as any).runTransaction !== "function") {
    console.warn(
      "[Petpooja Replay Guard] no runTransaction for fenced completion — claim kept (key=" + key + ")"
    );
    return false;
  }
  try {
    return await (db as any).runTransaction(async (tx: any) => {
      const snapshot: ClaimSnapshot = await tx.get(ref);
      if (!snapshot.exists || snapshot.data()?.claimOwner !== owner) return false;
      if (typeof tx.update === "function") tx.update(ref, patch);
      else if (typeof tx.set === "function") tx.set(ref, patch, { merge: true });
      else return false;
      return true;
    });
  } catch (err: any) {
    console.warn(
      "[Petpooja Replay Guard] fenced completion transaction failed — claim kept:",
      err?.message || err
    );
    return false;
  }
}

/**
 * Reclaim an expired (or concurrently removed) claim so the caller can retry
 * the atomic create exactly once. The expiry check and the delete run in one
 * transaction, so if a fresh claim lands between our first read and the
 * delete, the retry observes the new doc and refuses to reclaim it. Missing/
 * unreadable expiry is NOT proof of expiry — keep the duplicate verdict in
 * that case (fail closed). NO non-transactional fallback: an unavailable or
 * failed transaction returns false, so the duplicate doc is kept and the
 * caller refuses the redelivery instead of racing a fresh claim.
 */
async function releaseExpiredClaim(key: string): Promise<boolean> {
  const ref = db.collection(PETPOOJA_REPLAY_COLLECTION).doc(key);
  if (typeof (db as any).runTransaction !== "function") {
    console.warn(
      "[Petpooja Replay Guard] no runTransaction for expired-claim reclaim — duplicate kept (key=" +
        key +
        ")"
    );
    return false;
  }
  try {
    return await (db as any).runTransaction(async (tx: any) => {
      const snapshot: ClaimSnapshot = await tx.get(ref);
      if (!snapshot.exists) return true;
      if (!isClaimReclaimable(snapshot.data(), Date.now())) return false;
      tx.delete(ref);
      return true;
    });
  } catch (err: any) {
    console.warn(
      "[Petpooja Replay Guard] expired-claim transaction failed (keeping duplicate verdict):",
      err?.message || err
    );
    return false;
  }
}

/**
 * A retryable answer is a request for the vendor to resend the SAME body. The
 * claim was taken before the handler ran, so it must be released (owner-
 * fenced) once the response really finishes; otherwise the redelivery 409s
 * and the handler never gets a second chance. A non-retryable finish instead
 * stamps the claim `completed`. An early `close` (aborted response) keeps the
 * claim untouched. Returns a settlement promise that resolves once the
 * fenced write has run (never rejects), so callers that are able to await it
 * can; the response lifecycle itself is unchanged.
 */
function watchForFinish(req: Request, res: Response, key: string, owner: string): Promise<boolean> {
  // Lightweight response stubs in unit tests need not be full EventEmitters.
  if (typeof (res as any).once !== "function") return Promise.resolve(false);
  let finished = false;
  let settle: Promise<boolean> | null = null;
  const runSettlement = (): Promise<boolean> => {
    if (settle) return settle;
    settle = (async () => {
      const status = Number(res.statusCode);
      try {
        if (Number.isFinite(status) && status >= RETRYABLE_STATUS_MIN) {
          const released = await releaseClaimIfOwner(key, owner);
          if (released) {
            console.log(`[Petpooja Replay Guard] released claim after ${status} response`);
          } else {
            console.warn(
              `[Petpooja Replay Guard] retryable claim no longer ours — left untouched (key=${key})`
            );
          }
          return released;
        }
        return await completeClaimIfOwner(key, owner);
      } catch (err: any) {
        console.error(
          "[Petpooja Replay Guard] failed to settle claim on finish:",
          err?.message || err
        );
        return false;
      }
    })();
    return settle;
  };
  // Expose the settlement so a caller that CAN await post-response work
  // (tests, wrappers) does not have to guess when the fenced write landed.
  let resolveSettlement: (value: boolean) => void = () => undefined;
  const settlement = new Promise<boolean>(resolve => {
    resolveSettlement = resolve;
  });
  (res as any).once("finish", () => {
    finished = true;
    void runSettlement().then(resolveSettlement, () => resolveSettlement(false));
  });
  (res as any).once("close", () => {
    if (!finished) {
      console.warn(
        `[Petpooja Replay Guard] response closed before finish — claim kept (key=${key})`
      );
      resolveSettlement(false);
    }
  });
  (req as any).petpoojaReplaySettlement = settlement;
  const locals = (res as any).locals;
  if (locals && typeof locals === "object") locals.petpoojaReplaySettlement = settlement;
  return settlement;
}

/** Bounded operational ref for the duplicate audit row — never a whole payload. */
function boundedReplayRef(value: unknown, max = 200): string | null {
  const candidate = Array.isArray(value) ? value[0] : value;
  if (typeof candidate === "number" && Number.isFinite(candidate)) {
    return String(candidate).slice(0, max);
  }
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** Canonical audit endpoint derived from the request path (case-insensitive). */
function replayAuditEndpoint(req: Request): PetpoojaWebhookEndpoint | null {
  const path = String(req.path || req.originalUrl || "")
    .split("?")[0]
    .toLowerCase()
    .replace(/\/+$/, "");
  if (path.endsWith("/petpooja/stockwebhook")) return "/petpooja/stockWebhook";
  if (path.endsWith("/petpooja/menu-sync")) return "/petpooja/menu-sync";
  if (path.endsWith("/petpooja/webhook")) return "/petpooja/webhook";
  return null;
}

/**
 * Refuse a duplicate with 409 — and, for an admitted (authenticated)
 * duplicate only, leave one bounded audit row (`outcome: error`,
 * `detail: replay_409`) so a refused redelivery is visible in
 * `pos_webhook_audits`. Exactly one row per refusal: the handler (and its
 * route audit) never runs for a duplicate, so this cannot double-audit, and
 * the auth gate upstream means an unauthenticated caller can never reach
 * here to amplify writes. (`!== false` mirrors this guard's admission
 * convention: the flag is set by `verifyPetpoojaAuth` before mounting, and
 * the credential-less read shape is already skipped above.) Best-effort:
 * the audit helper already swallows persistence errors, and any failure
 * here must never delay or replace the 409.
 */
async function refuseDuplicate(req: Request, res: Response): Promise<void> {
  try {
    if ((req as any).petpoojaAuthenticated !== false) {
      const endpoint = replayAuditEndpoint(req);
      if (endpoint) {
        const body =
          req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};
        await auditPetpoojaWebhook({
          endpoint,
          outcome: "error",
          detail: "replay_409",
          restId: boundedReplayRef(extractPetpoojaWebhookRestId(body)),
          orderId: boundedReplayRef(
            body.order_id ?? body.orderID ?? body.clientOrderID ?? body.client_order_id ?? body.petpooja_order_id
          ),
          itemId:
            endpoint === "/petpooja/stockWebhook"
              ? boundedReplayRef(body.item_id ?? body.itemID ?? body.itemId, 64)
              : null,
        });
      }
    }
  } catch (err: any) {
    console.warn(
      "[Petpooja Replay Guard] duplicate audit failed (non-blocking):",
      err?.message || err
    );
  }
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
  const owner = String(data.claimOwner);
  (req as any).petpoojaReplayKey = key;
  (req as any).petpoojaReplayGuard = replayGuard;
  (req as any).petpoojaReplayClaimOwner = owner;
  (req as any).petpoojaReplaySettlement = watchForFinish(req, res, key, owner);
}

/**
 * Express middleware — mounted AFTER `verifyPetpoojaAuth` on every write route.
 * 401 on a stale/missing-when-required timestamp; 409 on an exact duplicate;
 * 503 when the durable dedup store cannot be read/written (fail closed, let
 * Petpooja retry instead of applying an unrecorded state change).
 */
/** Bare-read shape from the parsed body, falling back to the raw body. */
function isBareStoreStatusRead(req: Request): boolean {
  if (looksLikePetpoojaStoreStatusRead(req.body)) return true;
  const raw = (req as any).rawBody;
  const text = Buffer.isBuffer(raw)
    ? raw.toString("utf8")
    : typeof raw === "string"
      ? raw
      : null;
  if (!text) return false;
  try {
    return looksLikePetpoojaStoreStatusRead(JSON.parse(text));
  } catch {
    return false;
  }
}

export async function guardPetpoojaReplay(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  // The documented bare `{restID}` Get Store Status read is read-only;
  // deduping it would turn a harmless repeat poll into a 409. Skip by SHAPE
  // (bare restID, no status/order keys) regardless of the authenticated
  // flag — an AUTHENTICATED bare poll is the same read and previously
  // 409'd on its second delivery. The shape carries no order reference and
  // no status key, so no mutating handler can act on it.
  if (
    isBareStoreStatusRead(req) ||
    (req as any).petpoojaAuthenticated === false
  ) {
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

    // Fresh owner nonce + fresh expiry stamps per claim attempt: the retry
    // after an expired-claim reclaim must not reuse the first attempt's
    // owner, or a late settlement from that attempt could be confused with
    // the claim that actually won.
    const makeClaim = (): Record<string, unknown> => {
      const now = Date.now();
      return {
        replayKey: key,
        claimOwner: randomUUID(),
        state: "claimed",
        endpoint: String(req.path || req.originalUrl || "").split("?")[0] || null,
        eventHeader,
        timestampHeader,
        replayGuard,
        receivedAt: FieldValue.serverTimestamp(),
        inFlightExpiresAt: new Date(now + IN_FLIGHT_CLAIM_TTL_MS),
        expiresAt: new Date(now + REPLAY_TTL_MS),
      };
    };

    try {
      await claimReplay(req, res, makeClaim(), replayGuard);
    } catch (err: unknown) {
      if (!isAlreadyExistsError(err)) throw err;
      // Maybe the TTL policy never ran: reclaim a genuinely expired key and
      // retry the atomic create once. An active key stays a hard 409.
      if (!(await releaseExpiredClaim(key))) {
        await refuseDuplicate(req, res);
        return;
      }
      try {
        await claimReplay(req, res, makeClaim(), replayGuard);
      } catch (retryErr: unknown) {
        // Another invocation won the re-claimed key — it owns the delivery.
        if (!isAlreadyExistsError(retryErr)) throw retryErr;
        await refuseDuplicate(req, res);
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
