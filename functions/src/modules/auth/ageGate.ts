import { db } from "../../core/firebase";

/**
 * Server-side age gate (P-74).
 *
 * `dateOfBirth` is currently optional on customer profiles (`users/{uid}` and
 * `customers/{uid}`). Where a profile has a `dateOfBirth` value, order
 * creation and payable payment-intent creation fail closed if the customer is
 * under 18 years old (computed in India Standard Time, UTC+05:30) or if the
 * stored `dateOfBirth` cannot be verified (malformed string, invalid calendar
 * date, future date, or unexpected type). Read failures fail closed with 503.
 *
 * Write-once ownership (P-74 hardening): Firestore rules deny client writes to
 * `dateOfBirth` on `customers/{uid}` and `users/{uid}`; the only writer is the
 * server route `POST /auth/dateOfBirth`, which sets it atomically on both docs
 * and refuses with 409 `DOB_ALREADY_SET` once a valid DOB exists. A minor can
 * therefore no longer omit-then-clear or rewrite a stored DOB to bypass this gate.
 *
 * Missing/null/empty `dateOfBirth` is still ALLOWED at checkout for launch:
 * the owner has not mandated age collection at checkout. Making DOB mandatory
 * before ordering/payment is the remaining owner policy decision.
 *
 * `verifyPayment` is intentionally NOT gated here because it reconciles
 * payments that the gateway may already have captured; blocking it would
 * strand captured customer funds instead of confirming or refunding them.
 */

export const MINIMUM_ORDER_AGE_YEARS = 18;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_WITH_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface CalendarDate {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

export interface AgeGateReader {
  get: (ref: any) => Promise<any>;
}

export type AgeGateErrorCode =
  | "AGE_GATE_UNDER_18"
  | "AGE_GATE_INVALID_DOB"
  | "AGE_VERIFICATION_UNAVAILABLE";

export class AgeGateError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: AgeGateErrorCode,
    message: string
  ) {
    super(message);
    this.name = "AgeGateError";
  }
}

export function calendarDateInIst(ms: number): CalendarDate {
  const ist = new Date(ms + IST_OFFSET_MS);
  return {
    year: ist.getUTCFullYear(),
    month: ist.getUTCMonth() + 1,
    day: ist.getUTCDate(),
  };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function isAfter(a: CalendarDate, b: CalendarDate): boolean {
  if (a.year !== b.year) return a.year > b.year;
  if (a.month !== b.month) return a.month > b.month;
  return a.day > b.day;
}

export function calculateAgeYears(dob: CalendarDate, today: CalendarDate): number {
  let age = today.year - dob.year;
  if (today.month < dob.month || (today.month === dob.month && today.day < dob.day)) {
    age -= 1;
  }
  return age;
}

/**
 * Parses a stored `dateOfBirth` value.
 * - `null`: field is absent / null / blank (optional DOB not supplied).
 * - `"invalid"`: field is present but malformed, invalid calendar date, or unsupported type.
 * - `CalendarDate`: verified calendar date (IST for timestamps/Dates).
 */
export function parseDateOfBirth(raw: unknown): CalendarDate | null | "invalid" {
  if (raw === undefined || raw === null) return null;

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const dateMatch = ISO_DATE_RE.exec(trimmed);
    if (dateMatch) {
      const year = Number(dateMatch[1]);
      const month = Number(dateMatch[2]);
      const day = Number(dateMatch[3]);
      return isValidCalendarDate(year, month, day) ? { year, month, day } : "invalid";
    }

    const dtMatch = ISO_DATETIME_WITH_TZ_RE.exec(trimmed);
    if (dtMatch) {
      const year = Number(dtMatch[1]);
      const month = Number(dtMatch[2]);
      const day = Number(dtMatch[3]);
      if (!isValidCalendarDate(year, month, day)) return "invalid";
      const parsedMs = Date.parse(trimmed);
      return Number.isFinite(parsedMs) ? calendarDateInIst(parsedMs) : "invalid";
    }

    return "invalid";
  }

  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? calendarDateInIst(ms) : "invalid";
  }

  if (typeof raw === "object" && typeof (raw as { toDate?: unknown }).toDate === "function") {
    try {
      const converted = (raw as { toDate: () => unknown }).toDate();
      if (!(converted instanceof Date)) return "invalid";
      const ms = converted.getTime();
      return Number.isFinite(ms) ? calendarDateInIst(ms) : "invalid";
    } catch {
      return "invalid";
    }
  }

  return "invalid";
}

export function assertDateOfBirthIsAdult(raw: unknown, nowMs: number = Date.now()): void {
  const dob = parseDateOfBirth(raw);
  if (dob === null) return;

  if (dob === "invalid") {
    throw new AgeGateError(
      403,
      "AGE_GATE_INVALID_DOB",
      "Your date of birth on file could not be verified. Update your profile date of birth to continue."
    );
  }

  const today = calendarDateInIst(nowMs);
  if (isAfter(dob, today)) {
    throw new AgeGateError(
      403,
      "AGE_GATE_INVALID_DOB",
      "Your date of birth on file could not be verified. Update your profile date of birth to continue."
    );
  }

  if (calculateAgeYears(dob, today) < MINIMUM_ORDER_AGE_YEARS) {
    throw new AgeGateError(
      403,
      "AGE_GATE_UNDER_18",
      "Customers under 18 years of age cannot place orders or make payments."
    );
  }
}

/**
 * Checks both `users/{uid}.dateOfBirth` and `customers/{uid}.dateOfBirth`.
 * Fails closed if either document carries an under-18 or invalid `dateOfBirth`,
 * or if the profile lookup fails.
 */
export async function assertCustomerAgeAllowed(
  uid: string | undefined | null,
  reader?: AgeGateReader,
  nowMs: number = Date.now()
): Promise<void> {
  const normalizedUid = typeof uid === "string" ? uid.trim() : "";
  if (!normalizedUid || normalizedUid === "guest") return;

  if (!db || typeof db.collection !== "function") {
    throw new AgeGateError(
      503,
      "AGE_VERIFICATION_UNAVAILABLE",
      "Age verification is temporarily unavailable — please retry checkout."
    );
  }

  let userSnap: any;
  let customerSnap: any;
  try {
    const userRef = db.collection("users").doc(normalizedUid);
    const customerRef = db.collection("customers").doc(normalizedUid);
    if (reader) {
      // Sequential reads keep compatibility with minimal transaction doubles.
      userSnap = await reader.get(userRef);
      customerSnap = await reader.get(customerRef);
    } else {
      [userSnap, customerSnap] = await Promise.all([userRef.get(), customerRef.get()]);
    }
  } catch {
    throw new AgeGateError(
      503,
      "AGE_VERIFICATION_UNAVAILABLE",
      "Age verification is temporarily unavailable — please retry checkout."
    );
  }

  if (typeof userSnap?.exists !== "boolean" || typeof customerSnap?.exists !== "boolean") {
    throw new AgeGateError(
      503,
      "AGE_VERIFICATION_UNAVAILABLE",
      "Age verification is temporarily unavailable — please retry checkout."
    );
  }

  const values: unknown[] = [];
  if (userSnap.exists) values.push(userSnap.data()?.dateOfBirth);
  if (customerSnap.exists) values.push(customerSnap.data()?.dateOfBirth);

  for (const rawDob of values) {
    assertDateOfBirthIsAdult(rawDob, nowMs);
  }
}
