import { db } from "./firebase";
import { config, isDeclaredProduction } from "../config/env";
import { FieldValue } from "firebase-admin/firestore";

export interface DevErrorSnapshot {
  id?: string;
  source: "payments" | "petpooja" | "porter" | "dispatch" | "tickets" | "notifications" | "auth" | "system";
  severity: "low" | "medium" | "high" | "p0_critical";
  message: string;
  errorStack?: string;
  context?: Record<string, any>;
  orderId?: string;
  branchId?: string;
  customerId?: string;
  razorpayPaymentId?: string;
  porterOrderId?: string;
  petpoojaOrderId?: string;
  /**
   * Persisted developer-alert marker (epoch ms of the last ACKNOWLEDGED
   * Slack/Discord send for this snapshot id). A deterministic `snapshotId`
   * dedupes the Firestore row, but without this marker every retry/tick
   * re-paged the channels. `lastAlertedAtMs` mirrors the naming the
   * capture-recovery lanes already persist, so ops tooling reads either.
   */
  alertSentAtMs?: number;
  lastAlertedAtMs?: number;
  createdAt: FieldValue;
}

/**
 * How long an acknowledged developer alert suppresses re-alerting for the
 * same deterministic snapshot id. Matches the 10-minute permanent-fault
 * alert suppression TTL used by the coupon obligation worker, so a caller
 * that re-arms its own alert after that TTL is not silently overruled here.
 */
export const DEVELOPER_ALERT_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

/** Alias kept short for call sites/tests that import the dedupe window. */
export const ALERT_DEDUPE_WINDOW_MS = DEVELOPER_ALERT_DEDUPE_WINDOW_MS;

/** Bounded in-process fallback, used only when the snapshot ref cannot be read. */
const alertSentAtBySnapshotId = new Map<string, number>();
const ALERT_SENT_FALLBACK_MAX_ENTRIES = 1000;

function rememberAlertSent(snapshotId: string, atMs: number): void {
  if (alertSentAtBySnapshotId.has(snapshotId)) alertSentAtBySnapshotId.delete(snapshotId);
  while (alertSentAtBySnapshotId.size >= ALERT_SENT_FALLBACK_MAX_ENTRIES) {
    const oldest = alertSentAtBySnapshotId.keys().next().value;
    if (oldest === undefined) break;
    alertSentAtBySnapshotId.delete(oldest);
  }
  alertSentAtBySnapshotId.set(snapshotId, atMs);
}

/** Epoch-ms for the shapes a stored timestamp can take (number/Date/ISO/Firestore Timestamp). */
function toEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof value === "string" && value.trim()) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  if (value !== null && typeof value === "object") {
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.toMillis === "function") {
      const ms = (candidate.toMillis as () => unknown)();
      return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : null;
    }
    const seconds = candidate._seconds ?? candidate.seconds;
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
      const nanos = candidate._nanoseconds ?? candidate.nanoseconds;
      const extraMs = typeof nanos === "number" && Number.isFinite(nanos) ? Math.floor(nanos / 1_000_000) : 0;
      return seconds * 1000 + extraMs;
    }
  }
  return null;
}

/** Last acknowledged alert send persisted on a snapshot doc, under any known field name. */
function alertSentAtMsOf(data: unknown): number | null {
  if (data === null || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const direct = [
    record.alertSentAtMs,
    record.lastAlertedAtMs,
    record.alertedAtMs,
    record.lastAlertAtMs,
    record.alertSentAt,
    record.lastAlertSentAt,
    record.alertAtMs,
  ];
  for (const value of direct) {
    const ms = toEpochMs(value);
    if (ms !== null) return ms;
  }
  const nested = record.alert;
  if (nested !== null && typeof nested === "object") {
    const nestedRecord = nested as Record<string, unknown>;
    return toEpochMs(nestedRecord.sentAtMs) ?? toEpochMs(nestedRecord.sentAt);
  }
  return null;
}

/**
 * Honest alert heading: only a `p0_critical` snapshot is a P0. A `high`
 * alert must not borrow P0 urgency — on-call triage reads the label.
 */
function alertHeading(severity: DevErrorSnapshot["severity"]): string {
  return severity === "p0_critical"
    ? "🚨 *[BURGONOMICS P0 ALERT]*"
    : "⚠️ *[BURGONOMICS HIGH ALERT]*";
}

/**
 * Masks sensitive customer PII in compliance with India's Digital Personal Data Protection (DPDP) Act 2023.
 */
function maskIdentifier(val?: string): string {
  if (!val) return "";
  if (val.length <= 4) return "****";
  return val.substring(0, 2) + "****" + val.substring(val.length - 2);
}

/**
 * Keys that must never persist in a snapshot context (PII / secrets).
 * Callers pass operational refs (orderId/branchId); anything looking like
 * contact data, credentials, or raw bodies is dropped at the boundary.
 */
const FORBIDDEN_CONTEXT_KEYS = /phone|address|token|secret|otp|password|card|cvv|rawbody/i;

/**
 * Indian mobile in every shape the customer app and its fixtures write:
 * `+919876543210`, `+91 98240 55678`, `+91-98765-43210`, `98240 55678`,
 * `98765-43210`, `09876543210`.
 *
 * The previous pattern required TEN CONTIGUOUS DIGITS after an optional `+91`,
 * so every separated shape — and the plain `+91…` E.164 form itself, whose
 * trailing `\b` cannot fire after the 12th digit — reached Firestore and the
 * Slack/Discord alert body verbatim. Separators are therefore allowed BETWEEN
 * digits, and lookarounds replace `\b` so a 10-digit window is never carved out
 * of a longer numeric id (`ord_1793599121207` stays readable for ops).
 */
const INDIAN_MOBILE = /(?<!\d)(?:\+?91[\s-]?)?0?[6-9](?:[\s-]?\d){9}(?!\d)/g;

/** Readable mask: first two + last two digits of the national (10-digit) part. */
function maskPhoneDigits(matched: string): string {
  const national = matched.replace(/\D/g, "").slice(-10);
  if (national.length <= 4) return "****";
  return `${national.slice(0, 2)}****${national.slice(-2)}`;
}

/**
 * Postal-address signal. Only used for CONTEXT VALUES (never for the
 * operator-authored message): a value that names a street/plot type AND carries
 * a number is a delivery address, so the whole value is redacted rather than
 * stored. Requiring the digit keeps ordinary short values (`provider`,
 * `reason`, ids) untouched.
 */
const ADDRESS_SIGNAL =
  /\b(?:road|rd|street|lane|nagar|colony|sector|apartment|flat|floor|block|cross|layout|chowk|marg|society|tower|villa|bungalow|plot|enclave|residency|heights|pincode|pin code)\b/i;
const ADDRESS_REDACTED = "[redacted: address]";

/** Free-text PII scrubber shared by snapshot messages and context values. */
function scrubFreeText(text: string): string {
  return (
    text
      // Free text lands in single-line alert/log rendering: never let CR/LF
      // from an interpolated name/message split it into forged extra lines.
      .replace(/[\r\n]+/g, " ")
      // A payment id may be embedded in a longer token (`ump_gate_pay_abc`), where
      // `\b` does NOT fire after the underscore — that was leaking raw ids into
      // alert text. Anchor on the id shape itself instead.
      .replace(/(pay_[A-Za-z0-9]+)/g, (_m, id) => maskIdentifier(id))
      .replace(INDIAN_MOBILE, (matched) => maskPhoneDigits(matched))
      .replace(
        /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
        (m) => {
          const [local, domain] = m.split("@");
          return `${(local || "").slice(0, 2)}****@${domain}`;
        }
      )
  );
}

function looksLikePostalAddress(value: string): boolean {
  return ADDRESS_SIGNAL.test(value) && /\d/.test(value);
}

/**
 * Keys are dropped, values are scrubbed: a caller passing
 * `{detail: "deliver to 12 MG Road"}` used to store the address because only
 * the KEY was checked. Applied at every nesting level.
 */
function isForbiddenContextKey(key: string): boolean {
  if (FORBIDDEN_CONTEXT_KEYS.test(key)) return true;
  // Stack frames are the widest free-text field a caller can smuggle into a
  // context object; production snapshots must not keep them (see below).
  return isDeclaredProduction() && /^error_?stack$/i.test(key);
}

const PII_SCRUB_MAX_DEPTH = 6;

function scrubContextValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return looksLikePostalAddress(value) ? ADDRESS_REDACTED : scrubFreeText(value);
  }
  if (depth >= PII_SCRUB_MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    return value.map((entry) => scrubContextValue(entry, depth + 1));
  }
  if (value === null || typeof value !== "object") return value;
  // Only plain objects are walked: Firestore sentinels, Dates and class
  // instances are written as-is by the SDK.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !isForbiddenContextKey(key))
      .map(([key, entry]) => [key, scrubContextValue(entry, depth + 1)])
  );
}

function scrubContext(
  context: Record<string, any> | undefined
): Record<string, any> | undefined {
  if (!context) return undefined;
  return scrubContextValue(context) as Record<string, any>;
}

export interface AlertDeliveryReport {
  /** Channels configured for this process (0 means nothing could ever send). */
  channelsConfigured: number;
  /** Channels whose transport ACKNOWLEDGED (res.ok only). */
  channelsAcknowledged: number;
  /** True when a fresh persisted marker suppressed this send (already paged within the window). */
  deduplicated?: boolean;
  /**
   * Sanitized failure codes only — e.g. `slack_http_503`, `slack_transport`,
   * `discord_http_500`. Never a URL, body, or provider response text.
   */
  failures: string[];
}

export interface CaptureErrorSnapshotOptions {
  /**
   * Opt-in delivery proof. When true, the promise REJECTS with a typed error
   * unless at least one alert transport acknowledged the send. Default false
   * keeps every existing caller's behaviour (resolve, even on transport
   * failure).
   */
  requireAlertDelivery?: boolean;
  /**
   * Deterministic snapshot id, so a retry overwrites one row instead of
   * spamming — and, when the previous send for that id was acknowledged
   * within `DEVELOPER_ALERT_DEDUPE_WINDOW_MS`, does not page again. The
   * marker is persisted on the snapshot doc (`alertSentAtMs`), so this
   * holds across instances/ticks, not just within one process.
   */
  snapshotId?: string;
  /**
   * When true, still writes `dev_error_snapshots/{snapshotId}` (including a
   * deterministic `snapshotId`) while skipping `dispatchDeveloperAlert`.
   */
  suppressAlert?: boolean;
}

/** Typed rejection from `captureErrorSnapshot(..., { requireAlertDelivery: true })`. */
export interface AlertDeliveryError extends Error {
  code: "ALERT_NO_CHANNEL" | "ALERT_DELIVERY_FAILED";
  detail: AlertDeliveryReport;
}

/**
 * Captures an error snapshot into Firestore dev_error_snapshots collection
 * and triggers developer alert channels (Slack/Discord) for P0/high severity errors.
 *
 * PII boundary: customerId and payment/porter/POS ids are masked before
 * persistence (DPDP Act 2023) — orderId/branchId stay raw so ops can still
 * find the order. Forbidden context keys are dropped, not stored, and the
 * string values of the keys that survive are scrubbed (phone / email / payment
 * id / postal address). `errorStack` is kept in dev and dropped in a declared
 * production process.
 *
 * DELIVERY PROOF: by default this resolves with the snapshot id whatever the
 * transport did (the historical contract — a resolved id is NOT proof of
 * delivery). Callers that must know use `requireAlertDelivery`.
 */
export async function captureErrorSnapshot(
  snapshot: Omit<DevErrorSnapshot, "createdAt">,
  opts?: CaptureErrorSnapshotOptions
): Promise<string> {
  const explicitSnapshotId =
    typeof opts?.snapshotId === "string" && opts.snapshotId.trim() ? opts.snapshotId.trim() : null;
  const snapshotId =
    explicitSnapshotId ?? `err_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const alertingSeverity = snapshot.severity === "high" || snapshot.severity === "p0_critical";
  const nowMs = Date.now();
  const scrubbedContext: Record<string, any> | undefined = scrubContext(snapshot.context);
  // Caller-built messages often interpolate raw payment ids
  // (e.g. "Unmatched captured payment pay_...") — mask those too, along
  // with any pasted Indian mobile numbers and email addresses (DPDP:
  // free-text fields routinely carry contact PII into snapshots). The message
  // stays operator-authored prose, so only phone/email/payment-id masking is
  // applied here — the address heuristic is for context VALUES only.
  const scrubbedMessage = scrubFreeText(snapshot.message);
  const maskedSnapshot: DevErrorSnapshot = {
    ...snapshot,
    message: scrubbedMessage,
    // Stack frames are dev-only evidence: a production snapshot is durable
    // storage, and a stack carries file paths plus whatever a thrown error
    // interpolated. Omitting the key (rather than writing undefined) is what
    // keeps Firestore from rejecting the insert below.
    errorStack: isDeclaredProduction() ? undefined : snapshot.errorStack,
    customerId: snapshot.customerId ? maskIdentifier(snapshot.customerId) : undefined,
    razorpayPaymentId: snapshot.razorpayPaymentId
      ? maskIdentifier(snapshot.razorpayPaymentId)
      : undefined,
    porterOrderId: snapshot.porterOrderId ? maskIdentifier(snapshot.porterOrderId) : undefined,
    petpoojaOrderId: snapshot.petpoojaOrderId
      ? maskIdentifier(snapshot.petpoojaOrderId)
      : undefined,
    context: scrubbedContext,
    id: snapshotId,
    createdAt: FieldValue.serverTimestamp(),
  };

  // Firestore rejects an explicitly-`undefined` field value, so every optional
  // key has to be OMITTED rather than set to undefined — including any key a
  // caller passed as `undefined` through the `...snapshot` spread above.
  // Writing the object as-is made EVERY snapshot insert throw
  // `Cannot use "undefined" as a Firestore value (found in field "customerId")`.
  // That throw was swallowed by the catch below, so no `dev_error_snapshots`
  // row was ever persisted for a Petpooja failure — the "manual review
  // required" / "KOT push failed" trail ops relies on silently did not exist.
  const fullSnapshot = Object.fromEntries(
    Object.entries(maskedSnapshot).filter(([, value]) => value !== undefined)
  ) as DevErrorSnapshot;

  // Developer-alert dedupe (deterministic ids only): read the marker a
  // previous acknowledged send persisted on this snapshot doc. A fresh
  // marker means retries/ticks for the same failure already paged within
  // the window, so page once. An unreadable/missing marker fails OPEN to
  // alerting — suppressing on uncertainty could swallow the only page.
  // The bounded in-process map is consulted only when the ref cannot be
  // read at all (get missing/throwing), never over a readable store.
  let persistedAlertSentAtMs: number | null = null;
  let alertDeduplicated = false;
  if (explicitSnapshotId && db && typeof db.collection === "function") {
    try {
      const ref = db.collection("dev_error_snapshots").doc(snapshotId) as {
        get?: () => Promise<{ exists?: boolean; data?: () => unknown }>;
      };
      if (typeof ref?.get === "function") {
        const existing = await ref.get();
        const existingData =
          existing?.exists === false || typeof existing?.data !== "function" ? undefined : existing.data();
        persistedAlertSentAtMs = alertSentAtMsOf(existingData);
      } else {
        persistedAlertSentAtMs = alertSentAtBySnapshotId.get(snapshotId) ?? null;
      }
    } catch (err) {
      console.warn("[Errors] Could not read alert-sent marker; alerting fail-open:", err);
      persistedAlertSentAtMs = alertSentAtBySnapshotId.get(snapshotId) ?? null;
    }
    if (
      persistedAlertSentAtMs !== null &&
      nowMs >= persistedAlertSentAtMs &&
      nowMs - persistedAlertSentAtMs < DEVELOPER_ALERT_DEDUPE_WINDOW_MS
    ) {
      alertDeduplicated = true;
    }
  }

  // If high or P0, dispatch webhook notification with sanitized PII.
  // NOTE: alert on fullSnapshot (masked), never the raw caller snapshot.
  // Dispatch precedes the single snapshot write so that write can carry the
  // marker only when a transport actually acknowledged — a failed send
  // stays re-alertable on the next retry instead of being marked sent.
  let report: AlertDeliveryReport = {
    channelsConfigured: 0,
    channelsAcknowledged: 0,
    failures: [],
  };
  if (alertDeduplicated) {
    // Already acknowledged within the window: delivery proof stays honest
    // for `requireAlertDelivery` callers without re-paging the channels.
    report = { channelsConfigured: 1, channelsAcknowledged: 1, failures: [], deduplicated: true };
  } else if (!opts?.suppressAlert && alertingSeverity) {
    report = await dispatchDeveloperAlert(snapshotId, fullSnapshot);
  }

  // Marker to persist on this write: a fresh ack stamps now; a deduped or
  // suppressed retry preserves the previous marker (the plain `set` below
  // would otherwise erase it and the next tick would page again).
  const markerMs =
    report.channelsAcknowledged > 0 && !alertDeduplicated
      ? nowMs
      : persistedAlertSentAtMs;
  const persistedSnapshot: DevErrorSnapshot =
    markerMs !== null
      ? { ...fullSnapshot, alertSentAtMs: markerMs, lastAlertedAtMs: markerMs }
      : fullSnapshot;
  if (markerMs !== null && report.channelsAcknowledged > 0 && !alertDeduplicated) {
    rememberAlertSent(snapshotId, markerMs);
  }

  try {
    if (db && typeof db.collection === "function") {
      await db.collection("dev_error_snapshots").doc(snapshotId).set(persistedSnapshot);
    }
  } catch (err) {
    console.error("[Errors] Failed to write dev_error_snapshot to Firestore:", err);
  }

  if (opts?.requireAlertDelivery) {
    // Proving delivery is only meaningful for an alerting severity; a `medium`
    // snapshot has no alert lane to acknowledge, so requiring one would always
    // fail. Report that honestly rather than pretending it was sent.
    if (snapshot.severity !== "high" && snapshot.severity !== "p0_critical") {
      const wrongSeverity: AlertDeliveryError = Object.assign(
        new Error("Alert delivery was required for a non-alerting severity"),
        { code: "ALERT_NO_CHANNEL" as const, detail: report }
      );
      throw wrongSeverity;
    }
    if (report.channelsAcknowledged === 0) {
      const typed: AlertDeliveryError = Object.assign(
        new Error(
          report.channelsConfigured === 0
            ? "No developer-alert channel is configured — nowhere to deliver"
            : `No developer-alert transport acknowledged the send (${report.failures.join(",")})`
        ),
        {
          code:
            report.channelsConfigured === 0
              ? ("ALERT_NO_CHANNEL" as const)
              : ("ALERT_DELIVERY_FAILED" as const),
          detail: report,
        }
      );
      throw typed;
    }
  }

  return snapshotId;
}

/**
 * B5-S1 (H36) user-safe error copy map: technical detail (gateway ids, raw
 * provider text, stack hints) is logs-only. Routes expose ONLY these strings
 * via toUserSafeMessage() — never err.message from money/auth/dispatch paths.
 */
export const USER_SAFE_ERROR_COPY: Record<string, string> = {
  // Tickets
  TICKET_NOT_FOUND: "Support ticket not found. Please refresh and try again.",
  TICKET_REFUND_NO_ORDER: "This ticket has no linked order, so an automatic refund is not possible. Our team will help you another way.",
  TICKET_REFUND_NO_PAYMENT: "No online payment was captured for this order, so there is nothing to refund automatically. Our team will help you another way.",
  TICKET_REFUND_FAILED: "The refund could not be processed right now. Your ticket stays open and our team will retry shortly.",
  TICKET_RATE_LIMITED: "You are raising tickets too quickly. Please wait a few minutes and try again.",
  TICKET_TOO_MANY_OPEN: "You already have several open tickets. Please wait for an update on those first.",
  TICKET_INVALID_INPUT: "Some ticket details look invalid. Please check the form and try again.",
  TICKET_FORBIDDEN: "You do not have permission to perform this ticket action.",
  TICKET_MESSAGE_EMPTY: "Your reply is empty. Please write a message first.",
  TICKET_ALREADY_RESOLVED: "This ticket is already resolved. Reopen it before resolving again.",
  TICKET_NOT_PENDING: "This ticket is already resolved.",
  TICKET_RESOLUTION_IN_PROGRESS: "Another staff member is resolving this ticket right now. Refresh in a minute.",
  TICKET_RESOLUTION_CLAIM_LOST: "The resolution lease on this ticket moved on (it was taken over after a stall). Refresh and retry.",
  TICKET_RESOLUTION_RETRY: "The ticket is busy under another write right now. Please retry in a moment.",
  // Notifications
  NOTIFY_BAD_TOKEN: "Push registration failed. Please reopen the app and allow notifications.",
  NOTIFY_SEND_FAILED: "Notification could not be delivered, but your request was saved.",
  // Generic fallbacks
  BAD_REQUEST: "Something in the request looks invalid. Please check and try again.",
  UNAUTHORIZED: "Please sign in again to continue.",
  FORBIDDEN: "You do not have permission to do that.",
  RATE_LIMITED: "Too many attempts. Please wait a bit and try again.",
  INTERNAL: "Something went wrong on our side. Please try again in a bit.",
};

/**
 * Coded service error: carries a stable user-safe code + HTTP status.
 * Services throw these; routes map code -> USER_SAFE_ERROR_COPY for clients
 * while the technical message stays in logs/snapshots only.
 */
export function serviceError(code: keyof typeof USER_SAFE_ERROR_COPY | string, technical: string, statusCode: number): Error & { code: string; statusCode: number } {
  const err = new Error(technical) as Error & { code: string; statusCode: number };
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

/** Resolve any thrown error to its user-safe client string (H36). */
export function toUserSafeMessage(err: any): string {
  const code = err?.code;
  if (typeof code === "string" && USER_SAFE_ERROR_COPY[code]) {
    return USER_SAFE_ERROR_COPY[code];
  }
  return USER_SAFE_ERROR_COPY.INTERNAL;
}

/**
 * Dispatches developer alerts to Slack and/or Discord webhooks with PII
 * redaction. The heading names the snapshot's actual severity — `high` is
 * not labelled P0; only `p0_critical` is.
 *
 * Returns a DELIVERY REPORT rather than swallowing everything: only a transport
 * that answered `res.ok` counts as acknowledged. Failure codes are sanitized to
 * a stable shape (`slack_http_503`, `slack_transport`) so they can be persisted
 * on a retry record — a webhook URL, request body, or provider text must never
 * leak into storage or logs.
 */
async function dispatchDeveloperAlert(
  snapshotId: string,
  snapshot: Omit<DevErrorSnapshot, "createdAt">
): Promise<AlertDeliveryReport> {
  const alertText =
    `${alertHeading(snapshot.severity)}: ${snapshot.message}\n` +
    `• *Source*: \`${snapshot.source}\`\n` +
    `• *Severity*: \`${snapshot.severity}\`\n` +
    `• *Snapshot ID*: \`${snapshotId}\`\n` +
    (snapshot.orderId ? `• *Order ID*: \`${snapshot.orderId}\`\n` : "") +
    (snapshot.branchId ? `• *Branch ID*: \`${snapshot.branchId}\`\n` : "") +
    // customerId arrives pre-masked from captureErrorSnapshot; mask again
    // defensively in case this function is ever called directly.
    (snapshot.customerId ? `• *Customer*: \`${maskIdentifier(snapshot.customerId)}\`\n` : "");

  const report: AlertDeliveryReport = {
    channelsConfigured: 0,
    channelsAcknowledged: 0,
    failures: [],
  };

  /** Attempt one channel; only `res.ok` is an acknowledgement. */
  const send = async (
    channel: "slack" | "discord",
    url: string,
    body: Record<string, any>
  ): Promise<void> => {
    report.channelsConfigured += 1;
    try {
      const res: any = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        // P2: captureErrorSnapshot awaits this on inline request paths — a
        // hung Slack webhook must not hold the caller until platform timeout.
        signal: AbortSignal.timeout(10_000),
      });
      if (res && typeof res.ok === "boolean" && res.ok) {
        report.channelsAcknowledged += 1;
        return;
      }
      // A non-2xx (or a transport shim that never sets `ok`) is NOT delivery.
      const status =
        res && typeof res.status === "number" && Number.isFinite(res.status)
          ? Math.floor(res.status)
          : null;
      report.failures.push(`${channel}_http_${status === null ? "unknown" : status}`);
    } catch {
      // Never persist provider text or the URL: a stable, sanitized code only.
      report.failures.push(`${channel}_transport`);
    }
  };

  // Slack Webhook
  if (config.alerts.slackWebhookUrl) {
    await send("slack", config.alerts.slackWebhookUrl, { text: alertText });
  }

  // Discord Webhook
  if (config.alerts.discordWebhookUrl) {
    await send("discord", config.alerts.discordWebhookUrl, { content: alertText });
  }

  if (report.channelsConfigured === 0) {
    console.warn(
      "[Errors] No developer-alert channel configured (SLACK_DEV_WEBHOOK_URL / DISCORD_DEV_WEBHOOK_URL)"
    );
  } else if (report.channelsAcknowledged === 0) {
    console.warn("[Errors] No developer-alert transport acknowledged:", report.failures.join(","));
  }

  return report;
}
