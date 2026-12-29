import { FieldValue } from "firebase-admin/firestore";
import { z } from "zod";
import { db } from "../../core/firebase";
import {
  calculateAgeYears,
  calendarDateInIst,
  parseDateOfBirth,
} from "./ageGate";

/**
 * Write-once, server-owned customer date of birth (P-74 hardening).
 *
 * Firestore rules deny client writes to `dateOfBirth` on both `users/{uid}` and
 * `customers/{uid}`. This module is the ONLY write path: it validates a strict
 * calendar date (`YYYY-MM-DD`) with a plausible age of 13..120 years (IST) and
 * writes both profile documents atomically in one transaction. If EITHER doc
 * already holds a valid calendar DOB, the whole transaction refuses with
 * 409 `DOB_ALREADY_SET` and writes nothing — a minor cannot clear or rewrite a
 * stored DOB to slip past the checkout age gate.
 *
 * Note: setting a DOB is open from age 13, but ordering/payment still requires
 * age >= 18 via `ageGate.ts`. Missing DOB remains allowed at checkout for launch
 * (owner policy decision pending; see `ageGate.ts`).
 */

export const MIN_SETTABLE_DOB_AGE_YEARS = 13;
export const MAX_SETTABLE_DOB_AGE_YEARS = 120;

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Basic shape guard for `validateBody`; calendar/plausibility rules live in `validateSettableDateOfBirth`. */
export const setDateOfBirthSchema = z
  .object({
    dateOfBirth: z.string().trim().min(1).max(32),
  })
  .strict();

export type DateOfBirthErrorCode =
  | "INVALID_DATE_OF_BIRTH"
  | "DOB_ALREADY_SET"
  | "DOB_UNAVAILABLE";

export class DateOfBirthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: DateOfBirthErrorCode,
    message: string
  ) {
    super(message);
    this.name = "DateOfBirthError";
  }
}

function hasValidDob(raw: unknown): boolean {
  const parsed = parseDateOfBirth(raw);
  return parsed !== null && parsed !== "invalid";
}

/**
 * Validates and normalizes a client-submitted `YYYY-MM-DD` date of birth.
 * Returns the canonical `YYYY-MM-DD` string. Never includes the DOB in errors.
 */
export function validateSettableDateOfBirth(raw: unknown, nowMs: number = Date.now()): string {
  if (typeof raw !== "string") {
    throw new DateOfBirthError(
      400,
      "INVALID_DATE_OF_BIRTH",
      "Enter your date of birth in YYYY-MM-DD format."
    );
  }
  const trimmed = raw.trim();
  if (!ISO_DATE_ONLY_RE.test(trimmed)) {
    throw new DateOfBirthError(
      400,
      "INVALID_DATE_OF_BIRTH",
      "Enter your date of birth in YYYY-MM-DD format."
    );
  }

  const parsed = parseDateOfBirth(trimmed);
  if (parsed === null || parsed === "invalid") {
    throw new DateOfBirthError(400, "INVALID_DATE_OF_BIRTH", "Enter a real calendar date of birth.");
  }

  const age = calculateAgeYears(parsed, calendarDateInIst(nowMs));
  if (age < MIN_SETTABLE_DOB_AGE_YEARS || age > MAX_SETTABLE_DOB_AGE_YEARS) {
    throw new DateOfBirthError(
      400,
      "INVALID_DATE_OF_BIRTH",
      "Date of birth must be for someone between 13 and 120 years old."
    );
  }

  const mm = String(parsed.month).padStart(2, "0");
  const dd = String(parsed.day).padStart(2, "0");
  return `${String(parsed.year).padStart(4, "0")}-${mm}-${dd}`;
}

export interface SetDateOfBirthResult {
  success: true;
  dateOfBirth: string;
}

export async function setDateOfBirthForUser(
  uid: string | undefined | null,
  rawDob: unknown,
  nowMs: number = Date.now()
): Promise<SetDateOfBirthResult> {
  const normalizedUid = typeof uid === "string" ? uid.trim() : "";
  if (!normalizedUid) {
    throw new DateOfBirthError(503, "DOB_UNAVAILABLE", "We couldn't save your date of birth right now. Please try again.");
  }

  // Throws typed 400 INVALID_DATE_OF_BIRTH before touching Firestore.
  const dateOfBirth = validateSettableDateOfBirth(rawDob, nowMs);
  const birthYearForLog = dateOfBirth.slice(0, 4);

  if (!db || typeof db.runTransaction !== "function") {
    throw new DateOfBirthError(
      503,
      "DOB_UNAVAILABLE",
      "Date of birth service is temporarily unavailable. Please try again later."
    );
  }

  try {
    await db.runTransaction(async (tx: any) => {
      const userRef = db.collection("users").doc(normalizedUid);
      const customerRef = db.collection("customers").doc(normalizedUid);

      // Sequential reads before any write (compatible with minimal transaction doubles).
      const userSnap = await tx.get(userRef);
      const customerSnap = await tx.get(customerRef);

      const userHasDob = userSnap?.exists ? hasValidDob(userSnap.data()?.dateOfBirth) : false;
      const customerHasDob = customerSnap?.exists
        ? hasValidDob(customerSnap.data()?.dateOfBirth)
        : false;

      if (userHasDob || customerHasDob) {
        throw new DateOfBirthError(
          409,
          "DOB_ALREADY_SET",
          "Your date of birth is already set and can't be changed."
        );
      }

      const stamp = FieldValue.serverTimestamp();
      const payload = {
        dateOfBirth,
        dateOfBirthSetAt: stamp,
        updatedAt: stamp,
      };
      // Merge writes keep existing profile fields and create either doc if absent.
      tx.set(userRef, payload, { merge: true });
      tx.set(customerRef, payload, { merge: true });
    });
  } catch (err: unknown) {
    if (err instanceof DateOfBirthError) throw err;
    const errCode =
      (err as { code?: unknown } | null)?.code ??
      (err instanceof Error ? err.name : "unknown");
    // Log birth year only — never month/day/full DOB or raw payload.
    console.error(
      `[auth/dateOfBirth] transaction failed (birthYear=${birthYearForLog}, code=${String(errCode)})`
    );
    throw new DateOfBirthError(
      503,
      "DOB_UNAVAILABLE",
      "We couldn't save your date of birth right now. Please try again."
    );
  }

  console.info(`[auth/dateOfBirth] set write-once DOB (birthYear=${birthYearForLog})`);
  return { success: true, dateOfBirth };
}
