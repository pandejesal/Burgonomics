import { describe, it, expect } from "vitest";

/**
 * DIRECT unit tests for `retryBackoff.ts` — the shared schedule + lease
 * parser both scheduler lanes depend on. The worker-level suites exercise
 * these helpers end-to-end; this file pins the parser/classifier contract
 * itself, especially the two traps the old inline reads fell into:
 *   - a `{seconds, nanoseconds}` timestamp (deserialized Firestore shape)
 *     reading as 0 / "unresolved" instead of its real instant;
 *   - a far-future lease reading as a live lock forever instead of
 *     "unreadable" once it passes the skew cap.
 */
import {
  PETPOOJA_MAX_RETRY_ATTEMPTS,
  PETPOOJA_RETRY_BACKOFF_MS,
  LEASE_FUTURE_SKEW_CAP_MS,
  petpoojaRetryDelayMs,
  petpoojaRetryScheduledAtMs,
  leaseTimestampMs,
  leaseAgeMs,
  isLeaseFresh,
  petpoojaNextRetryAtMsOf,
  isPetpoojaRetryDue,
  classifyPetpoojaPushClaim,
} from "../src/modules/petpooja/retryBackoff";

const MINUTE = 60_000;
const T0 = 1_700_000_000_000;

describe("retryBackoff — backoff schedule", () => {
  it("doubles 5m → 10m → 20m → 40m and caps the attempt limit at the schedule length", () => {
    expect(PETPOOJA_RETRY_BACKOFF_MS).toEqual([5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 40 * MINUTE]);
    expect(PETPOOJA_MAX_RETRY_ATTEMPTS).toBe(PETPOOJA_RETRY_BACKOFF_MS.length);
    expect([1, 2, 3, 4].map((n) => petpoojaRetryDelayMs(n))).toEqual([
      5 * MINUTE,
      10 * MINUTE,
      20 * MINUTE,
      40 * MINUTE,
    ]);
  });

  it("reuses the last step beyond the schedule and reads 0/NaN as the first step", () => {
    expect(petpoojaRetryDelayMs(99)).toBe(40 * MINUTE);
    expect(petpoojaRetryDelayMs(0)).toBe(5 * MINUTE);
    expect(petpoojaRetryDelayMs(Number.NaN)).toBe(5 * MINUTE);
    expect(petpoojaRetryDelayMs(-3)).toBe(5 * MINUTE);
  });

  it("schedules the next attempt at now + delay(retryCount)", () => {
    expect(petpoojaRetryScheduledAtMs(2, T0)).toBe(T0 + 10 * MINUTE);
    expect(petpoojaRetryScheduledAtMs(4, T0)).toBe(T0 + 40 * MINUTE);
  });
});

describe("retryBackoff — leaseTimestampMs shapes", () => {
  it("reads epoch-ms numbers and rejects non-positive numbers", () => {
    expect(leaseTimestampMs(T0)).toBe(T0);
    expect(leaseTimestampMs(0)).toBe(0);
    expect(leaseTimestampMs(-5)).toBe(0);
    expect(leaseTimestampMs(Number.NaN)).toBe(0);
  });

  it("reads Dates, toMillis() timestamps, {seconds} and {_seconds} objects", () => {
    expect(leaseTimestampMs(new Date(T0))).toBe(T0);
    expect(leaseTimestampMs({ toMillis: () => T0 })).toBe(T0);
    expect(leaseTimestampMs({ seconds: T0 / 1000, nanoseconds: 0 })).toBe(T0);
    expect(leaseTimestampMs({ seconds: T0 / 1000, nanoseconds: 500_000_000 })).toBe(T0 + 500);
    expect(leaseTimestampMs({ _seconds: T0 / 1000, _nanoseconds: 0 })).toBe(T0);
    // A Timestamp-like whose toMillis disagrees with seconds: toMillis wins.
    expect(leaseTimestampMs({ toMillis: () => T0 + 1, seconds: 1 })).toBe(T0 + 1);
  });

  it("reads parseable date strings and returns 0 for everything unreadable", () => {
    expect(leaseTimestampMs(new Date(T0).toISOString())).toBe(T0);
    expect(leaseTimestampMs("not a date")).toBe(0);
    expect(leaseTimestampMs(null)).toBe(0);
    expect(leaseTimestampMs(undefined)).toBe(0);
    expect(leaseTimestampMs({})).toBe(0);
    expect(leaseTimestampMs(true)).toBe(0);
  });
});

describe("retryBackoff — leaseAgeMs / isLeaseFresh future skew", () => {
  it("measures age for past leases and 0 for a lease within the skew cap in the future", () => {
    expect(leaseAgeMs(T0 - 5 * MINUTE, T0)).toBe(5 * MINUTE);
    expect(leaseAgeMs(T0 + LEASE_FUTURE_SKEW_CAP_MS - 1, T0)).toBe(0);
    expect(isLeaseFresh(T0 + LEASE_FUTURE_SKEW_CAP_MS - 1, T0, 10 * MINUTE)).toBe(true);
  });

  it("treats a far-future poisoned lease as unreadable (never fresh), not a live lock", () => {
    expect(leaseAgeMs(T0 + LEASE_FUTURE_SKEW_CAP_MS + 1, T0)).toBe(Number.POSITIVE_INFINITY);
    expect(isLeaseFresh(T0 + 60 * MINUTE, T0, 10 * MINUTE)).toBe(false);
    // Same verdict through the {seconds} shape.
    expect(
      isLeaseFresh({ seconds: (T0 + 60 * MINUTE) / 1000 }, T0, 10 * MINUTE)
    ).toBe(false);
  });

  it("treats absent/unreadable leases as infinitely old", () => {
    expect(leaseAgeMs(null, T0)).toBe(Number.POSITIVE_INFINITY);
    expect(leaseAgeMs("garbage", T0)).toBe(Number.POSITIVE_INFINITY);
    expect(isLeaseFresh(undefined, T0, 10 * MINUTE)).toBe(false);
  });

  it("honours the TTL boundary: age == TTL is stale", () => {
    expect(isLeaseFresh(T0 - 10 * MINUTE + 1, T0, 10 * MINUTE)).toBe(true);
    expect(isLeaseFresh(T0 - 10 * MINUTE, T0, 10 * MINUTE)).toBe(false);
    expect(isLeaseFresh({ seconds: (T0 - MINUTE) / 1000 }, T0, 10 * MINUTE)).toBe(true);
  });
});

describe("retryBackoff — due checks", () => {
  it("treats legacy rows (absent/null/unreadable schedule) as due immediately", () => {
    expect(petpoojaNextRetryAtMsOf({})).toBe(0);
    expect(petpoojaNextRetryAtMsOf({ petpoojaNextRetryAtMs: null })).toBe(0);
    expect(isPetpoojaRetryDue({}, T0)).toBe(true);
    expect(isPetpoojaRetryDue({ petpoojaNextRetryAtMs: null }, T0)).toBe(true);
  });

  it("waits until the scheduled instant, through numeric and {seconds} shapes alike", () => {
    expect(isPetpoojaRetryDue({ petpoojaNextRetryAtMs: T0 + MINUTE }, T0)).toBe(false);
    expect(isPetpoojaRetryDue({ petpoojaNextRetryAtMs: T0 }, T0)).toBe(true);
    expect(isPetpoojaRetryDue({ petpoojaNextRetryAtMs: T0 - 1 }, T0)).toBe(true);
    expect(
      isPetpoojaRetryDue({ petpoojaNextRetryAtMs: { seconds: (T0 + MINUTE) / 1000 } }, T0)
    ).toBe(false);
    expect(petpoojaNextRetryAtMsOf({ petpoojaNextRetryAtMs: { seconds: T0 / 1000 } })).toBe(T0);
  });
});

describe("retryBackoff — classifyPetpoojaPushClaim (shared-parser parity)", () => {
  const TTL = 10 * MINUTE;

  it('returns "none" only for an absent/null send claim (provably never sent)', () => {
    expect(classifyPetpoojaPushClaim({}, T0, TTL)).toBe("none");
    expect(classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: null }, T0, TTL)).toBe("none");
    expect(classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: undefined }, T0, TTL)).toBe(
      "none"
    );
  });

  it('returns "busy" for a live claim in number, toMillis and {seconds} shapes', () => {
    expect(classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: T0 - MINUTE }, T0, TTL)).toBe(
      "busy"
    );
    expect(
      classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: { toMillis: () => T0 - MINUTE } }, T0, TTL)
    ).toBe("busy");
    expect(
      classifyPetpoojaPushClaim(
        { petpoojaPushClaimedAt: { seconds: (T0 - MINUTE) / 1000 } },
        T0,
        TTL
      )
    ).toBe("busy");
  });

  it('returns "unresolved" for expired, garbage, zero and far-future claims', () => {
    expect(
      classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: T0 - 11 * MINUTE }, T0, TTL)
    ).toBe("unresolved");
    expect(
      classifyPetpoojaPushClaim(
        { petpoojaPushClaimedAt: { seconds: (T0 - 11 * MINUTE) / 1000 } },
        T0,
        TTL
      )
    ).toBe("unresolved");
    expect(classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: 0 }, T0, TTL)).toBe("unresolved");
    expect(classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: "garbage" }, T0, TTL)).toBe(
      "unresolved"
    );
    // Far-future poisoned reading: unreadable via the shared parser — NOT a
    // live "busy" lease (the old number-only classifier said busy here).
    expect(
      classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: T0 + 60 * MINUTE }, T0, TTL)
    ).toBe("unresolved");
    // ...while a slight future skew within the cap is still a live claim.
    expect(classifyPetpoojaPushClaim({ petpoojaPushClaimedAt: T0 + MINUTE }, T0, TTL)).toBe(
      "busy"
    );
  });
});
