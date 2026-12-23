import { createHash } from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { auth, db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { writeAuditLog } from "../audit/auditLog";
import {
  BROADCAST_PURPOSES,
  CustomerPurpose,
  NotificationKind,
  NotificationPurpose,
  SYSTEM_PURPOSE,
  STAFF_PURPOSE,
  classifyPurpose,
  isCustomerPurpose,
  isPromotionalPurpose,
} from "./registry";
import {
  MARKETING_CONSENT_PURPOSE,
  blocksPromotionalSend,
  blocksSend,
  readConsentDecision,
} from "../consent/consentGate";

/**
 * The single send gate (contract §2, §11).
 *
 * Every FCM primitive (`sendFcmMessage`, `sendMulticastFcm`, `dispatchFCM`)
 * resolves through here BEFORE touching the transport. The gate answers:
 *   - is `purpose` a known registry value (never inferred from data.type)?
 *   - does a customer send carry a server-resolved recipient uid?
 *   - is a staff send from a trusted actor?
 *   - is the sole bulk exception (`all_devices` broadcasts) in scope?
 *
 * A violation quarantines + audits + snapshots and throws `SendGateError`
 * before any messaging call: zero sends, never a silent fallback.
 */

export type SendGateReason =
  | "unknown_purpose"
  | "customer_recipient_missing"
  | "customer_topic_forbidden"
  | "broadcast_purpose_forbidden"
  | "marketing_consent_withdrawn"
  | "marketing_consent_unreadable"
  | "untrusted_actor"
  | "system_recipient_missing"
  | "system_topic_forbidden"
  | "system_badge_nonzero"
  | "continuation_without_customer_purpose";

export class SendGateError extends Error {
  readonly code: SendGateReason;
  readonly purpose: unknown;

  constructor(code: SendGateReason, message: string, purpose?: unknown) {
    super(message);
    this.name = "SendGateError";
    this.code = code;
    this.purpose = purpose;
  }
}

export interface SendActor {
  uid?: string | null;
  role?: string | null;
  branchIds?: readonly string[] | null;
  /** Set only by trusted server/route code — never by an HTTP body. */
  trusted?: boolean;
}

/** Convenience marker for trigger/scheduler/service senders. */
export const TRUSTED_SERVER_ACTOR: Readonly<SendActor> = Object.freeze({ trusted: true });

export interface SendRequest {
  /** Required. Unknown values are quarantined; `data.type` is never consulted. */
  purpose: unknown;
  recipientUid?: unknown;
  topic?: unknown;
  token?: unknown;
  tokens?: unknown;
  /** `all_devices` is the only bulk audience and broadcast's sole exception. */
  audience?: unknown;
  actor?: SendActor | null;
  /** Audit context only. Never classifies the send. */
  payloadType?: unknown;
  source?: string;
}

export interface ApprovedSend {
  kind: NotificationKind | "broadcast";
  purpose: NotificationPurpose;
  recipientUid?: string;
  topic?: string;
  tokens: string[];
  /** True only for the `all_devices` broadcast exception. */
  broadcast: boolean;
  /**
   * Customer account sends and DIRECT staff sends persist an inbox row before
   * FCM. A topic broadcast has an unknown recipient set, so it never does.
   */
  writesInbox: boolean;
  /** Staff topics/system reads zero preference documents. */
  preferenceGated: boolean;
  /** System sends are badge-0 only. */
  badge?: number;
}

export interface QuarantineInput {
  reason: SendGateReason;
  purpose?: unknown;
  recipientUid?: unknown;
  token?: string | null;
  actorUid?: string | null;
  source?: string;
  payloadType?: unknown;
  message: string;
}

function normalizeTokens(request: SendRequest): string[] {
  const candidates: unknown[] = [];
  if (typeof request.token === "string") candidates.push(request.token);
  if (Array.isArray(request.tokens)) candidates.push(...request.tokens);
  return [
    ...new Set(
      candidates.filter((value): value is string => typeof value === "string" && value.length > 0)
    ),
  ];
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function tokenPrefix(token: string | null | undefined): string {
  if (!token) return "";
  return token.length <= 8 ? token : `${token.slice(0, 8)}...`;
}

/**
 * Deterministic id keeps a repeated bad send to ONE quarantine row (no spam,
 * no second dangling document). The key never contains a full token or copy.
 */
function quarantineId(input: QuarantineInput): string {
  const raw = [
    input.reason,
    typeof input.purpose === "string" ? input.purpose : "unknown",
    asNonEmptyString(input.recipientUid) ?? "none",
    tokenPrefix(input.token),
  ].join("|");
  return `nq_${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

/** Best-effort forensic trail: quarantine row + audit + error snapshot. */
export async function quarantineSendFailure(input: QuarantineInput): Promise<string> {
  const id = quarantineId(input);
  const truncatedPurpose =
    typeof input.purpose === "string" ? input.purpose.slice(0, 64) : null;

  try {
    if (db && typeof db.collection === "function") {
      await db
        .collection("notification_quarantine")
        .doc(id)
        .set(
          {
            id,
            reason: input.reason,
            purpose: truncatedPurpose,
            recipientUid: asNonEmptyString(input.recipientUid) ?? null,
            tokenPrefix: tokenPrefix(input.token) || null,
            actorUid: input.actorUid ?? null,
            source: input.source ?? null,
            payloadType:
              typeof input.payloadType === "string" ? input.payloadType.slice(0, 64) : null,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
    }
  } catch (err: any) {
    console.warn("[SendGate] quarantine write failed (non-blocking):", err?.message || err);
  }

  await writeAuditLog({
    actorUid: input.actorUid ?? null,
    action: "notification_quarantined",
    targetType: "notification",
    targetId: id,
    metadata: {
      reason: input.reason,
      purpose: truncatedPurpose,
      payloadType:
        typeof input.payloadType === "string" ? input.payloadType.slice(0, 64) : null,
    },
  });

  await captureErrorSnapshot({
    source: "notifications",
    severity: "medium",
    message: input.message,
    context: { reason: input.reason, quarantineId: id },
  });

  return id;
}

function violation(request: SendRequest): { reason: SendGateReason; message: string } | null {
  if (classifyPurpose(request.purpose) === "unknown") {
    return {
      reason: "unknown_purpose",
      message: "notification send blocked: purpose is missing or not in the registry",
    };
  }

  const purpose = request.purpose as NotificationPurpose;
  const kind = classifyPurpose(purpose);
  const broadcast = request.audience === "all_devices";
  const hasTopic = typeof request.topic === "string" && request.topic.length > 0;

  if (broadcast) {
    if (!isCustomerPurpose(purpose) || !BROADCAST_PURPOSES.has(purpose as CustomerPurpose)) {
      return {
        reason: "broadcast_purpose_forbidden",
        message: "notification send blocked: all_devices audience allows offers/announcements only",
      };
    }
    return null;
  }

  if (kind === "customer") {
    if (!asNonEmptyString(request.recipientUid)) {
      return {
        reason: "customer_recipient_missing",
        message: "notification send blocked: customer purpose without a resolved recipient uid",
      };
    }
    if (hasTopic) {
      return {
        reason: "customer_topic_forbidden",
        message: "notification send blocked: customer purpose cannot target a topic",
      };
    }
    return null;
  }

  if (kind === "staff") {
    if (request.actor?.trusted !== true) {
      return {
        reason: "untrusted_actor",
        message: "notification send blocked: staff purpose requires a trusted server/route actor",
      };
    }
    return null;
  }

  // system (badge clear)
  if (!asNonEmptyString(request.recipientUid)) {
    return {
      reason: "system_recipient_missing",
      message: "notification send blocked: system purpose requires a recipient uid",
    };
  }
  if (hasTopic) {
    return {
      reason: "system_topic_forbidden",
      message: "notification send blocked: system purpose cannot target a topic",
    };
  }
  return null;
}

/**
 * Resolves a send request. Policy violations quarantine and throw; no I/O
 * against the messaging transport is performed here.
 */
export async function resolveSend(request: SendRequest): Promise<ApprovedSend> {
  const blocked = violation(request);
  if (blocked) {
    await quarantineSendFailure({
      reason: blocked.reason,
      purpose: request.purpose,
      recipientUid: request.recipientUid,
      token: typeof request.token === "string" ? request.token : null,
      actorUid: request.actor?.uid ?? null,
      source: request.source,
      payloadType: request.payloadType,
      message: blocked.message,
    });
    throw new SendGateError(blocked.reason, blocked.message, request.purpose);
  }

  const purpose = request.purpose as NotificationPurpose;
  const kind = classifyPurpose(purpose);
  const broadcast = request.audience === "all_devices";
  const tokens = normalizeTokens(request);
  const recipientUid = asNonEmptyString(request.recipientUid);
  const topic = asNonEmptyString(request.topic);

  // DPDP consent-state gate (W7-R5-F1) for a DIRECT promotional send.
  //
  // `device_prefs` is the per-installation toggle; the ACCOUNT-level decision
  // recorded by the privacy banner/settings lives in
  // `users/{uid}/consent_state/marketing`, and an explicit withdrawal there
  // must win. This covers a single-recipient offers/announcements send; the
  // `all_devices` broadcast has no per-recipient identity here and is gated by
  // the same reader inside `broadcastToDevices` before any token is addressed.
  // Absent state does not block (no recorded decision), but an unreadable
  // state FAILS CLOSED for promotional purposes: a failed read cannot prove
  // consent to market (consentGate.ts / H9).
  if (
    !broadcast &&
    kind === "customer" &&
    recipientUid &&
    isPromotionalPurpose(purpose)
  ) {
    const decision = await readConsentDecision(recipientUid, MARKETING_CONSENT_PURPOSE);
    // W8-R5-F3: the shared predicate owns what a decision means. Promotional
    // sends additionally treat `unreadable` as blocking (blocksPromotionalSend).
    const withdrawn = blocksSend(decision);
    if (withdrawn || blocksPromotionalSend(decision)) {
      const reason = withdrawn
        ? "marketing_consent_withdrawn"
        : "marketing_consent_unreadable";
      const message = withdrawn
        ? "notification send blocked: the recipient withdrew marketing consent (consent_state)"
        : "notification send blocked: the recipient's marketing consent state could not be read (fail-closed)";
      await quarantineSendFailure({
        reason,
        purpose,
        recipientUid,
        token: typeof request.token === "string" ? request.token : null,
        actorUid: request.actor?.uid ?? null,
        source: request.source,
        payloadType: request.payloadType,
        message,
      });
      throw new SendGateError(reason, message, purpose);
    }
  }

  if (broadcast) {
    return {
      kind: "broadcast",
      purpose,
      tokens,
      broadcast: true,
      writesInbox: false,
      preferenceGated: true,
    };
  }
  if (kind === "customer") {
    return {
      kind: "customer",
      purpose,
      recipientUid,
      tokens,
      broadcast: false,
      writesInbox: true,
      preferenceGated: true,
    };
  }
  if (kind === "staff") {
    // Direct send vs topic broadcast.
    //
    // firestore.rules:570-577 admits NO client create under
    // users/{userId}/notifications ("server-only via Admin SDK"), so an inbox
    // row is purely a server decision — the partner tray can only ever be
    // filled here. A DIRECT send carries a concrete, server-resolved recipient
    // uid (the device_tokens owner resolved by `resolveDispatchTarget`, never a
    // value taken from an HTTP body), so the row belongs under THAT uid. A
    // topic broadcast has an unknown recipient set: persisting it would need a
    // fan-out and would let one send touch arbitrary users' inboxes, so it
    // never qualifies.
    const direct = Boolean(recipientUid) && !topic;
    return {
      kind: "staff",
      purpose: STAFF_PURPOSE,
      recipientUid,
      topic,
      tokens,
      broadcast: false,
      writesInbox: direct,
      preferenceGated: false,
    };
  }
  return {
    kind: "system",
    purpose: SYSTEM_PURPOSE,
    recipientUid,
    tokens,
    broadcast: false,
    writesInbox: false,
    preferenceGated: false,
    badge: 0,
  };
}

/**
 * Shared badge-0 assertion for the system purpose. A badge clear must never
 * increment: reject anything that is not exactly zero before FCM - including an
 * APNs badge carried OUTSIDE `data.badge` (which used to pass the guard and
 * still advance the device badge).
 */
export function assertSystemBadgeZero(
  data: Record<string, unknown> | undefined,
  message?: { apns?: { payload?: { aps?: { badge?: unknown } } } } | null
): void {
  const raw = data?.badge;
  const numeric = typeof raw === "number" ? raw : Number(raw);
  const apnsBadge = message?.apns?.payload?.aps?.badge;
  if (!Number.isFinite(numeric) || numeric !== 0) {
    throw new SendGateError(
      "system_badge_nonzero",
      "notification send blocked: system purpose may only carry badge 0"
    );
  }
  if (apnsBadge !== undefined) {
    const apnsNumeric = typeof apnsBadge === "number" ? apnsBadge : Number(apnsBadge);
    if (!Number.isFinite(apnsNumeric) || apnsNumeric !== 0) {
      throw new SendGateError(
        "system_badge_nonzero",
        "notification send blocked: system purpose may only carry badge 0 (APNs badge)"
      );
    }
  }
}

export interface ResolvedDispatchTarget {
  ownerUid: string;
  role?: string;
  branchIds: string[];
}

/**
 * Route-side resolution for §3: device_tokens/{token} -> ownerUid (+ the
 * owner's current role/branch claims from users/{uid}). Returns null for an
 * unknown token; a token with no usable owner is reported as ambiguous so the
 * caller can answer one generic 403.
 */
export async function resolveDispatchTarget(
  token: string
): Promise<ResolvedDispatchTarget | null> {
  if (!token || !db || typeof db.collection !== "function") return null;
  let tokenData: Record<string, unknown> = {};
  try {
    const tokenSnap = await db.collection("device_tokens").doc(token).get();
    if (!tokenSnap?.exists) return null;
    tokenData = (tokenSnap.data() ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }

  const ownerUid = tokenData.userId;
  if (typeof ownerUid !== "string" || !ownerUid) return null;

  let role: string | undefined =
    typeof tokenData.role === "string" ? tokenData.role : undefined;
  let branchIds: string[] = Array.isArray(tokenData.branchIds)
    ? (tokenData.branchIds as unknown[]).filter((b): b is string => typeof b === "string")
    : [];

  try {
    const userSnap = await db.collection("users").doc(ownerUid).get();
    if (userSnap?.exists) {
      const userData = (userSnap.data() ?? {}) as Record<string, unknown>;
      if (typeof userData.role === "string") role = userData.role;
      if (Array.isArray(userData.branchIds)) {
        branchIds = userData.branchIds.filter((b): b is string => typeof b === "string");
      }
    }
    // requireRole's documented fallback: an unrefreshed claim may still have
    // its admin role recorded in admins/{uid}.
    if (!role) {
      const adminSnap = await db.collection("admins").doc(ownerUid).get();
      if (adminSnap?.exists) {
        const adminRole = (adminSnap.data() ?? {})?.role;
        if (typeof adminRole === "string") role = adminRole;
      }
    }
    // Canonical role source: custom claims. Only reached when Firestore has no
    // role, so the common path costs no Auth round-trip.
    if (!role && auth && typeof auth.getUser === "function") {
      const record = await auth.getUser(ownerUid);
      const claimRole = record?.customClaims?.role;
      if (typeof claimRole === "string") role = claimRole;
      const claimBranches = record?.customClaims?.branchIds;
      if (branchIds.length === 0 && Array.isArray(claimBranches)) {
        branchIds = claimBranches.filter((b: unknown): b is string => typeof b === "string");
      }
    }
  } catch {
    // Fail closed for staff dispatch: an unreadable role stays customer-class.
  }

  return { ownerUid, role, branchIds };
}

/** Audit row for an admin customer-token dispatch (never the full token/copy). */
export async function auditAdminDispatch(params: {
  actorUid: string;
  purpose: NotificationPurpose;
  recipientUid: string;
  token: string;
}): Promise<void> {
  await writeAuditLog({
    actorUid: params.actorUid,
    action: "notification_admin_sends",
    targetType: "customer_device",
    targetId: params.recipientUid,
    metadata: {
      purpose: params.purpose,
      targetClass: "customer",
      tokenPrefix: tokenPrefix(params.token),
    },
  });
}

/**
 * Audit row for an HTTP topic publish (POST /notifications/dispatch).
 * A topic fan-out reaches an unbounded audience, so every ACCEPTED publish
 * is recorded — actor, topic, owning branch and the data TYPE only. Title/
 * body/copy and free-form data values never enter the audit row. The
 * `broadcast` action name keeps the row in the sensitive-audit class (a
 * lost write alerts instead of dying silently). Denials are not audited
 * here (they send nothing); the route's generic 403 is the record.
 */
export async function auditTopicDispatch(params: {
  actorUid: string;
  role?: string | null;
  topic: string;
  branchId?: string | null;
  dataType?: string | null;
}): Promise<void> {
  await writeAuditLog({
    actorUid: params.actorUid,
    action: "notification_broadcast_topic_dispatch",
    targetType: "notification_topic",
    targetId: params.topic,
    metadata: {
      role: typeof params.role === "string" ? params.role.slice(0, 64) : null,
      branchId: params.branchId ?? null,
      dataType:
        typeof params.dataType === "string" ? params.dataType.slice(0, 64) : null,
      targetClass: "topic",
    },
  });
}
