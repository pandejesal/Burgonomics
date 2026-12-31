import { createHash } from "crypto";
import { z } from "zod";
import { makeFirebaseTokenDocIdSchema } from "../../core/docIds";
import { db } from "../../core/firebase";
import { FieldValue, FieldPath } from "firebase-admin/firestore";
import { sendMulticastFcm } from "./fcmClient";
import { truncatePushText } from "./templates";
import { writeAuditLog } from "../audit/auditLog";
import {
  BROADCAST_PURPOSES,
  CustomerPurpose,
  DISPATCH_STAFF_ROLES,
  isCustomerPurpose,
} from "./registry";
import {
  categoryEnabled,
  loadPrefsForDevices,
  prefsForDevice,
} from "./devicePrefs";
import { TRUSTED_SERVER_ACTOR } from "./sendGate";
import {
  MARKETING_CONSENT_PURPOSE,
  blocksPromotionalSend,
  blocksSend,
  loadConsentDecisions,
  type ConsentDecision,
} from "../consent/consentGate";

export const BroadcastSchema = z
  .object({
    title: z.string().trim().min(1, "Title is required").max(120),
    body: z.string().trim().min(1, "Body is required").max(1000),
    // Same bounded map contract as the HTTP dispatch schema: a broadcast's
    // data lands in BOTH the FCM payload (4 KB cap) and the broadcasts row.
    // `type` is server-owned ("broadcast") and may never be supplied/overridden.
    data: z
      .record(z.string().min(1).max(64), z.string().max(1024))
      .refine((data) => Object.keys(data).length <= 10, {
        message: "data must contain at most 10 entries",
      })
      .refine((data) => !Object.prototype.hasOwnProperty.call(data, "type"), {
        message: "data.type is reserved by the server",
      })
      .optional()
      .default({}),
    /**
     * Server-validated operator intent. Absent falls back to `announcements`
     * (the opt-in category, default false) and is recorded as
     * `purposeDefaulted: true`; an omitted field can never silently classify a
     * broadcast as promotional `offers` and bypass the announcements opt-in.
     */
    purpose: z.enum(["offers", "announcements"]).optional(),
    /**
     * Resume token from a previous wave (`nextCursor`). The ledger is walked in
     * document-id order; starting after this id makes deferred devices
     * reachable instead of permanently starving behind the 2000-device cap.
     * It is a `device_tokens` doc id, so use the same 1..500 token-doc schema
     * as registration/dispatch (a 301..500-char token must be resumable).
     */
    cursor: makeFirebaseTokenDocIdSchema({ min: 1, max: 500 }).optional(),
    /**
     * Optional caller-supplied idempotency key. Hashed with sha256 into a
     * deterministic `broadcasts/{id}` doc id so retried requests do not fan
     * out twice; omitted keeps existing random-id behavior.
     */
    idempotencyKey: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export type BroadcastInput = z.infer<typeof BroadcastSchema>;

/**
 * One wave caps here: a single request processes (and fans out to) at most
 * this many devices. The ledger walk still counts the full token base so
 * the remainder is disclosed as `deferredCount` instead of silently sent.
 */
export const BROADCAST_WAVE_LIMIT = 2000;
/** Cursor page size when walking the whole device_tokens ledger. */
export const BROADCAST_PAGE_SIZE = 500;
/** Safety bound on pagination loops (500 × 50 = counted device docs). */
const BROADCAST_MAX_PAGES = 50;

export type BroadcastStatus =
  | "sent"
  | "partial"
  | "failed"
  | "no_eligible_devices"
  | "no_devices";

/** sha256-hex a resume cursor for persistence; the raw value is a credential-like FCM token/doc id. */
function hashBroadcastCursor(cursor: string | null): string | null {
  return cursor ? createHash("sha256").update(cursor).digest("hex") : null;
}

/** Deterministic, Firestore-safe doc id for an idempotent broadcast request. */
function hashBroadcastIdempotencyKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function broadcastIdempotencyDocId(keyHash: string): string {
  return `idem_${keyHash}`;
}

function resultFromCompletedBroadcastDoc(
  broadcastId: string,
  existing: Record<string, any>,
  fallbackPurpose: CustomerPurpose,
  fallbackPurposeDefaulted: boolean
): BroadcastResult {
  const successCount = Number(existing.successCount ?? existing.sentCount ?? 0);
  const failureCount = Number(existing.failureCount ?? 0);
  const sentCount = Number(existing.sentCount ?? successCount);
  const status: BroadcastStatus =
    typeof existing.status === "string"
      ? (existing.status as BroadcastStatus)
      : sentCount > 0
        ? failureCount > 0
          ? "partial"
          : "sent"
        : Number(existing.targeted ?? 0) === 0
          ? "no_devices"
          : "no_eligible_devices";
  return {
    broadcastId,
    success: typeof existing.success === "boolean" ? existing.success : sentCount > 0,
    status,
    sentCount,
    purpose: (existing.purpose as CustomerPurpose) ?? fallbackPurpose,
    purposeDefaulted: Boolean(existing.purposeDefaulted ?? fallbackPurposeDefaulted),
    targeted: Number(existing.targeted ?? 0),
    totalDevices: Number(existing.totalDevices ?? existing.targeted ?? 0),
    deferredCount: Number(existing.deferredCount ?? 0),
    waveLimit: Number(existing.waveLimit ?? BROADCAST_WAVE_LIMIT),
    waveCapped: Boolean(existing.waveCapped),
    eligible: Number(existing.eligible ?? 0),
    customerEligible: Number(existing.customerEligible ?? 0),
    staffDevices: Number(existing.staffDevices ?? 0),
    successCount,
    failureCount,
    prunedCount: Number(existing.prunedCount ?? 0),
    providerAccepted: Number(existing.providerAccepted ?? successCount),
    providerFailed: Number(existing.providerFailed ?? 0),
    suppressedCount: Number(existing.suppressedCount ?? 0),
    suppressedAll: Boolean(existing.suppressedAll),
    consentSuppressedCount: Number(existing.consentSuppressedCount ?? 0),
    consentUnreadableSuppressedCount: Number(existing.consentUnreadableSuppressedCount ?? 0),
    consentUnresolved: Number(existing.consentUnresolved ?? 0),
    prefsUnreadableSuppressedCount: Number(existing.prefsUnreadableSuppressedCount ?? 0),
    ownerlessSuppressedCount: Number(existing.ownerlessSuppressedCount ?? 0),
    ...(existing.blockedReason ? { blockedReason: existing.blockedReason } : {}),
    legacyUnresolved: Number(existing.legacyUnresolved ?? 0),
    // Raw cursor is never persisted; only its sha256 form is returned on replay.
    nextCursor: null,
    nextCursorHash:
      typeof existing.nextCursorHash === "string" ? existing.nextCursorHash : null,
    reused: true,
  };
}

export interface BroadcastResult {
  success: boolean;
  status: BroadcastStatus;
  /** Devices the provider accepted — honest alias of successCount/providerAccepted. */
  sentCount: number;
  broadcastId: string;
  purpose: CustomerPurpose;
  /** True when the caller omitted `purpose` and the server fell back. */
  purposeDefaulted: boolean;
  targeted: number;
  /** Unique devices counted across the whole ledger walk. */
  totalDevices: number;
  /** Devices beyond this wave — counted and disclosed, never sent here. */
  deferredCount: number;
  waveLimit: number;
  waveCapped: boolean;
  eligible: number;
  customerEligible: number;
  staffDevices: number;
  successCount: number;
  failureCount: number;
  prunedCount: number;
  providerAccepted: number;
  providerFailed: number;
  suppressedCount: number;
  suppressedAll: boolean;
  /** Devices withheld because the owner RECORDED a marketing withdrawal. */
  consentSuppressedCount: number;
  /**
   * Devices withheld because the account's consent_state row could not be read
   * (promotional sends fail closed instead of sending unproven marketing).
   */
  consentUnreadableSuppressedCount: number;
  /** Accounts whose consent_state row could not be read (reported separately). */
  consentUnresolved: number;
  /** Devices withheld because their canonical device_prefs read failed. */
  prefsUnreadableSuppressedCount: number;
  /** Ownerless legacy devices withheld because marketing consent cannot be proven or withdrawn. */
  ownerlessSuppressedCount: number;
  /** Non-PII reason when the wave was suppressed instead of sent. */
  blockedReason?:
    | "marketing_consent_withdrawn"
    | "consent_unreadable"
    | "prefs_unreadable"
    | "ownerless_device";
  legacyUnresolved: number;
  /** Raw resume cursor — response-only, so the caller can start the next wave. Never persist it. */
  nextCursor: string | null;
  /** Opaque sha256 form of nextCursor; the only cursor form written to broadcasts/audit. */
  nextCursorHash: string | null;
  /** True when an idempotent retry returned the prior completed broadcast without re-sending. */
  reused?: boolean;
}

type Caller = { uid?: string; email?: string | null } | null | undefined;

interface BroadcastDevice {
  token: string;
  /** Ledger doc id — usually the token itself, kept for dead-token pruning. */
  docId?: string;
  uid?: string;
  installationId?: string;
  staff: boolean;
}

/**
 * Readiness-8: customer broadcast endpoint. This lists registered device
 * tokens (cursor-paginated ledger walk), applies the canonical `device_prefs` category at send
 * time (staff included, because `all_devices` is the sole bulk exception),
 * multicasts through the chunked/pruning sender, records a broadcasts doc
 * (UI history source) plus a security-registry row, and returns MEASURED
 * counts — never estimates and never a "delivered" claim. One request is
 * one wave: at most BROADCAST_WAVE_LIMIT devices are processed; any beyond
 * that are counted and returned as `deferredCount`, not sent here.
 */
export async function broadcastToDevices(
  rawInput: unknown,
  caller: Caller
): Promise<BroadcastResult> {
  const input = BroadcastSchema.parse(rawInput);
  // Defence in depth: schema rejects a client `type`; strip it anyway so even
  // a legacy caller can never override the server's broadcast classification.
  const broadcastData: Record<string, string> = Object.fromEntries(
    Object.entries(input.data || {}).filter(([key]) => key !== "type")
  );
  // No default may classify a send as marketing: omission means the opt-in
  // `announcements` category, and the defaulted flag is recorded for audit.
  const purposeDefaulted = input.purpose === undefined;
  const purpose = (input.purpose ?? "announcements") as CustomerPurpose;
  if (!isCustomerPurpose(purpose) || !BROADCAST_PURPOSES.has(purpose)) {
    throw new Error("broadcast purpose must be offers or announcements");
  }

  const title = input.title.trim();
  const body = truncatePushText
    ? truncatePushText(input.body.trim())
    : input.body.trim();

  const idempotencyKeyHash = input.idempotencyKey
    ? hashBroadcastIdempotencyKey(input.idempotencyKey)
    : null;
  const broadcastRef: any =
    db && typeof db.collection === "function"
      ? idempotencyKeyHash
        ? db.collection("broadcasts").doc(broadcastIdempotencyDocId(idempotencyKeyHash))
        : db.collection("broadcasts").doc()
      : null;
  const broadcastId =
    (broadcastRef as any)?.id ||
    (idempotencyKeyHash
      ? broadcastIdempotencyDocId(idempotencyKeyHash)
      : `bc_${Date.now().toString(36)}`);

  // Idempotent claim BEFORE reading the ledger or fanning out. Reusing the
  // deterministic doc id prevents duplicate sends on retries/concurrent calls.
  if (idempotencyKeyHash && broadcastRef) {
    const claimPayload = {
      title,
      body,
      data: broadcastData,
      purpose,
      purposeDefaulted,
      idempotencyState: "in_progress",
      idempotencyKeyHash,
      sentByUid: caller?.uid || null,
      sentByEmail: (caller as any)?.email || null,
      claimedAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
    };
    const resolveExisting = (existing: Record<string, any>): BroadcastResult => {
      if (
        existing.idempotencyState === "completed" ||
        (existing.idempotencyState === undefined && typeof existing.status === "string")
      ) {
        return resultFromCompletedBroadcastDoc(
          broadcastId,
          existing,
          purpose,
          purposeDefaulted
        );
      }
      const err: any = new Error(
        "A broadcast with this idempotencyKey is already in progress or awaiting reconciliation"
      );
      err.statusCode = 409;
      throw err;
    };

    const firestore: any = db as any;
    if (typeof firestore?.runTransaction === "function") {
      const claimOutcome = await firestore.runTransaction(async (tx: any) => {
        const snap = await tx.get(broadcastRef);
        if (snap?.exists) {
          return { claimed: false as const, existing: (snap.data?.() || {}) as Record<string, any> };
        }
        tx.set(broadcastRef, claimPayload);
        return { claimed: true as const, existing: null };
      });
      if (!claimOutcome.claimed) {
        return resolveExisting(claimOutcome.existing || {});
      }
    } else {
      const snap = await broadcastRef.get();
      if (snap?.exists) {
        return resolveExisting((snap.data?.() || {}) as Record<string, any>);
      }
      await broadcastRef.set(claimPayload);
    }
  }

  let fanOutStarted = false;
  let successCount = 0;
  let failureCount = 0;
  let providerFailed = 0;
  let prunedCount = 0;
  let waveDevices: BroadcastDevice[] = [];
  let totalDevices = 0;
  let deferredCount = 0;
  let waveCapped = false;
  let nextCursor: string | null = null;
  const eligible: string[] = [];
  let suppressedCount = 0;
  let consentSuppressedCount = 0;
  let consentUnreadableSuppressedCount = 0;
  let consentUnresolved = 0;
  let prefsUnreadableSuppressedCount = 0;
  let ownerlessSuppressedCount = 0;
  let legacyUnresolved = 0;
  let customerEligible = 0;
  let staffDevices = 0;
  let blockedReason: BroadcastResult["blockedReason"];

  try {
    const devices: BroadcastDevice[] = [];
    if (db && typeof db.collection === "function") {
      // Paginated ledger walk: cursor through EVERY page of device_tokens
      // instead of one capped `.limit()` read, which silently starved every
      // device past the cap. Pages degrade gracefully on shims without
      // orderBy/startAfter (single bounded read, no refetch loop).
      let cursor: string | null = input.cursor ?? null;
      for (let page = 0; page < BROADCAST_MAX_PAGES; page++) {
        let query: any = db.collection("device_tokens");
        let canPaginate = false;
        if (typeof query.orderBy === "function") {
          try {
            const documentId =
              FieldPath && typeof (FieldPath as any).documentId === "function"
                ? (FieldPath as any).documentId()
                : undefined;
            if (documentId !== undefined) {
              query = query.orderBy(documentId);
              canPaginate = typeof query.startAfter === "function";
            }
          } catch {
            canPaginate = false;
          }
        }
        if (cursor && canPaginate) {
          // The walk orders by documentId, so a plain id string is a valid
          // keyset value — no snapshot read. This keeps resume working even when
          // the handoff doc was pruned/deleted by this very broadcast.
          query = query.startAfter(cursor);
        } else if (cursor && !canPaginate) {
          throw new Error(
            "broadcast cursor resume requires startAfter support; refusing to resend the first wave"
          );
        }
        if (typeof query.limit === "function") {
          query = query.limit(BROADCAST_PAGE_SIZE);
        }
        const snap = await query.get();
        const docs: any[] = Array.isArray(snap?.docs)
          ? snap.docs
          : typeof snap?.forEach === "function"
            ? (() => {
                const collected: any[] = [];
                snap.forEach((d: any) => collected.push(d));
                return collected;
              })()
          : [];
        for (const d of docs) {
          const data = (d?.data() as any) || {};
          // The token FIELD is authoritative (it is the FCM credential); the doc
          // id is only its key. Preferring the id would address a phantom token
          // if the two ever diverged.
          const field = data.token;
          const id = typeof d?.id === "string" ? d.id : "";
          const token = typeof field === "string" && field ? field : id;
          if (!token) continue;
          const role = typeof data.role === "string" ? data.role : undefined;
          devices.push({
            token,
            docId: id || undefined,
            uid: typeof data.userId === "string" && data.userId ? data.userId : undefined,
            installationId:
              typeof data.installationId === "string" && data.installationId
                ? data.installationId
                : undefined,
            staff: data.isStaff === true || (!!role && DISPATCH_STAFF_ROLES.has(role)),
          });
        }
        if (docs.length === 0 || docs.length < BROADCAST_PAGE_SIZE) break;
        if (!canPaginate) break; // shim cannot advance a cursor — never refetch page 1
        cursor = typeof docs[docs.length - 1]?.id === "string" ? docs[docs.length - 1].id : null;
        if (page === BROADCAST_MAX_PAGES - 1) {
          console.warn(
            `[Broadcast] device_tokens pagination hit the ${BROADCAST_MAX_PAGES}-page safety bound; remaining devices wait for the next wave`
          );
        }
      }
    }

    // De-dupe on the credential, keeping the first metadata row.
    const seen = new Set<string>();
    const uniqueDevices = devices.filter((device) => {
      if (seen.has(device.token)) return false;
      seen.add(device.token);
      return true;
    });

    // Wave cap: only the first BROADCAST_WAVE_LIMIT devices are processed and
    // fanned out to by this request. The rest are deferred — disclosed via
    // `deferredCount` in the result, the broadcasts doc, and the audit log —
    // rather than silently expanding one request to the full ledger.
    totalDevices = uniqueDevices.length;
    waveDevices = uniqueDevices.slice(0, BROADCAST_WAVE_LIMIT);
    deferredCount = totalDevices - waveDevices.length;
    waveCapped = deferredCount > 0;
    // Handoff point for the next wave: the last device this request actually
    // processed. Without it the next request would re-select the same prefix and
    // every device past the cap would be unreachable forever.
    nextCursor = waveCapped
      ? waveDevices[waveDevices.length - 1]?.docId ?? null
      : null;
    if (waveCapped) {
      console.warn(
        `[Broadcast] wave capped at ${BROADCAST_WAVE_LIMIT} devices; ${deferredCount} deferred to a subsequent wave`
      );
    }

    const { byKey, failedKeys: prefsReadFailedKeys } = await loadPrefsForDevices(
      waveDevices.map((device) => ({ uid: device.uid, installationId: device.installationId }))
    );

    // DPDP consent-state gate (W7-R5-F1). `device_prefs` is the per-installation
    // toggle; `users/{uid}/consent_state/marketing` is the ACCOUNT's recorded
    // decision, which the settings/banner flow writes as durable evidence. An
    // explicit withdrawal wins over a device default, so a customer who said no
    // cannot keep receiving offers because another installation (or the offers
    // default) still says yes. Absent rows never withhold, but an UNREADABLE row
    // fails CLOSED for these promotional purposes (consentGate.ts / H9) and is
    // still counted in `consentUnresolved` so the failure stays visible.
    const consentByUid: Map<string, ConsentDecision> = new Map();
    if (purpose === "offers" || purpose === "announcements") {
      const consent = await loadConsentDecisions(
        waveDevices.map((device) => device.uid),
        MARKETING_CONSENT_PURPOSE
      );
      for (const [uid, decision] of consent.decisions) consentByUid.set(uid, decision);
      consentUnresolved = consent.unreadable.length;
    }

    for (const device of waveDevices) {
      if (device.staff) staffDevices += 1;
      if (!device.uid) {
        // Ownerless legacy tokens have no account owner, so DPDP marketing
        // consent (users/{uid}/consent_state/marketing) cannot be checked or
        // withdrawn. Fail closed for promotional broadcasts.
        ownerlessSuppressedCount += 1;
        suppressedCount += 1;
        continue;
      }
      const decision = consentByUid.get(device.uid) ?? "absent";
      const consentWithdrawn = blocksSend(decision);
      const consentUnreadable = blocksPromotionalSend(decision) && !consentWithdrawn;
      if (consentWithdrawn || consentUnreadable) {
        if (consentWithdrawn) consentSuppressedCount += 1;
        else consentUnreadableSuppressedCount += 1;
        suppressedCount += 1;
        continue;
      }
      const prefKey =
        device.uid && device.installationId
          ? `${device.uid}/${device.installationId}`
          : "";
      if (prefKey && prefsReadFailedKeys.has(prefKey)) {
        // Promotional sends fail closed when the canonical prefs read failed:
        // cannot prove the recipient enabled/unset this category.
        prefsUnreadableSuppressedCount += 1;
        suppressedCount += 1;
        continue;
      }
      const resolved = prefsForDevice(
        { uid: device.uid, installationId: device.installationId },
        byKey
      );
      if (!resolved.canonical) legacyUnresolved += 1;
      if (categoryEnabled(resolved.prefs, purpose)) {
        eligible.push(device.token);
        if (!device.staff) customerEligible += 1;
      } else {
        suppressedCount += 1;
      }
    }

    if (waveDevices.length > 0 && eligible.length === 0) {
      if (consentUnreadableSuppressedCount > 0) blockedReason = "consent_unreadable";
      else if (prefsUnreadableSuppressedCount > 0) blockedReason = "prefs_unreadable";
      else if (consentSuppressedCount > 0) blockedReason = "marketing_consent_withdrawn";
      else if (ownerlessSuppressedCount > 0) blockedReason = "ownerless_device";
    }
    if (consentUnresolved > 0 || prefsReadFailedKeys.size > 0) {
      console.warn(
        `[Broadcast] promotional fail-closed: ${consentUnresolved} consent state read(s) unreadable, ${prefsReadFailedKeys.size} device prefs read(s) unreadable`
      );
    }
    if (ownerlessSuppressedCount > 0) {
      console.warn(
        `[Broadcast] promotional fail-closed: ${ownerlessSuppressedCount} ownerless legacy device token(s) suppressed`
      );
    }

    if (eligible.length > 0) {
      fanOutStarted = true;
      const result = await sendMulticastFcm(
        eligible,
        {
          notification: { title, body },
          data: { ...broadcastData, type: "broadcast" },
        },
        undefined,
        {
          purpose,
          audience: "all_devices",
          actor: TRUSTED_SERVER_ACTOR,
          critical: true,
        }
      );
      successCount = result.successCount;
      failureCount = result.failureCount;
      providerFailed = result.providerFailed ?? 0;
      prunedCount = (result.prunedTokens || []).length;
      // Prune dead tokens the sender could not reach: broadcasts have no
      // single recipientUid, so scrub each dead token from its owner's
      // fcmTokens list and delete its ledger doc (by doc id — differs from
      // the token field on legacy rows; the sender deletes doc(token)).
      // Per-token isolation: one failed scrub never blocks the rest.
      if (prunedCount > 0 && db && typeof db.collection === "function") {
        const deviceByToken = new Map(waveDevices.map((d) => [d.token, d]));
        for (const deadToken of result.prunedTokens || []) {
          const device = deviceByToken.get(deadToken);
          try {
            const ledgerId = device?.docId || deadToken;
            const ledgerRef: any = db.collection("device_tokens").doc(ledgerId);
            if (ledgerRef && typeof ledgerRef.delete === "function") {
              await ledgerRef.delete();
            }
          } catch (pruneErr: any) {
            console.warn("[Broadcast Prune] device_tokens delete failed:", pruneErr?.message || pruneErr);
          }
          if (device?.uid) {
            try {
              const userRef: any = db.collection("users").doc(device.uid);
              if (userRef && typeof userRef.update === "function") {
                await userRef.update({ fcmTokens: FieldValue.arrayRemove(deadToken) });
              }
            } catch (pruneErr: any) {
              console.warn("[Broadcast Prune] users fcmTokens scrub failed:", pruneErr?.message || pruneErr);
            }
          }
        }
      }
    }
  } catch (err) {
    // Release an idempotency claim ONLY when no transport call was started;
    // once fan-out begins, keeping the claim prevents a double-send on retry.
    if (idempotencyKeyHash && broadcastRef && !fanOutStarted) {
      if (typeof broadcastRef.delete === "function") {
        await broadcastRef.delete().catch(() => undefined);
      }
    }
    throw err;
  }

  // Honest outcome: a wave that reached nobody (no devices, all suppressed,
  // or every provider send rejected) is not a success, whatever was recorded.
  const sentCount = successCount ?? 0;
  const status: BroadcastStatus =
    eligible.length === 0
      ? waveDevices.length === 0
        ? "no_devices"
        : "no_eligible_devices"
      : sentCount === 0
        ? "failed"
        : failureCount > 0 || providerFailed > 0
          ? "partial"
          : "sent";
  const success = sentCount > 0;
  const nextCursorHash = hashBroadcastCursor(nextCursor);
  const metrics = {
    success,
    status,
    sentCount,
    purpose,
    purposeDefaulted,
    targeted: waveDevices.length,
    totalDevices,
    deferredCount,
    waveLimit: BROADCAST_WAVE_LIMIT,
    waveCapped,
    // Raw cursor: returned to the caller for resume only (see persistedMetrics).
    nextCursor,
    nextCursorHash,
    eligible: eligible.length,
    customerEligible,
    staffDevices,
    providerAccepted: successCount,
    providerFailed,
    prunedCount,
    suppressedCount,
    suppressedAll: waveDevices.length > 0 && eligible.length === 0,
    consentSuppressedCount,
    consentUnreadableSuppressedCount,
    consentUnresolved,
    prefsUnreadableSuppressedCount,
    ownerlessSuppressedCount,
    ...(blockedReason ? { blockedReason } : {}),
    legacyUnresolved,
  };
  // The resume cursor is a `device_tokens` doc id — normally the raw FCM token.
  // It must reach the caller (the next wave starts after it), but only its
  // hashed/opaque form may be persisted into brand-readable history/audit docs.
  const persistedMetrics = {
    ...metrics,
    nextCursor: nextCursorHash,
    nextCursorHash,
    successCount,
    failureCount,
  };
  if (broadcastRef) {
    const docPayload = {
      title,
      body,
      data: broadcastData,
      ...persistedMetrics,
      // Legacy UI aliases: the same provider-acknowledgement numbers.
      successCount,
      failureCount,
      targeted: waveDevices.length,
      sentByUid: caller?.uid || null,
      sentByEmail: (caller as any)?.email || null,
      ...(idempotencyKeyHash
        ? {
            idempotencyState: "completed",
            idempotencyKeyHash,
            completedAt: FieldValue.serverTimestamp(),
          }
        : {
            createdAt: FieldValue.serverTimestamp(),
          }),
    };
    if (idempotencyKeyHash) {
      await broadcastRef.set(docPayload, { merge: true });
    } else {
      await broadcastRef.set(docPayload);
    }
  }

  await writeAuditLog({
    actorUid: caller?.uid ?? null,
    actorEmail: (caller as any)?.email ?? null,
    action: success ? "broadcast_sent" : "broadcast_not_sent",
    targetType: "broadcast",
    targetId: broadcastId,
    metadata: persistedMetrics,
  });

  return {
    broadcastId,
    ...metrics,
    successCount,
    failureCount,
  };
}
