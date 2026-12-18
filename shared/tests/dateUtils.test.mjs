/**
 * dateUtils contract pins (W13-R5-F1).
 *
 * Run:  node --test shared/tests/dateUtils.test.mjs
 *   or  npm test --prefix shared
 *
 * Node 24 strips the TypeScript annotations, so this exercises the REAL
 * shared/src/utils/dateUtils.ts rather than a copied reimplementation.
 *
 * Pinned semantics:
 *   - MMMM renders the full month name (MMMM is replaced before MMM);
 *   - relative units are truncated, never rounded up across a band top
 *     (59,999 ms is "59 seconds ago", never "60 seconds ago");
 *   - epoch 0 is a real instant, not an empty input;
 *   - the month band never answers "12 months" (364 days is 11 months) and
 *     the year band starts at exactly 365 days.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatDate,
  formatTime,
  getRelativeTime,
} from "../src/utils/dateUtils.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Fixed clock so every relative assertion is deterministic. */
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const realNow = Date.now;

function atFixedNow(run) {
  Date.now = () => NOW;
  try {
    return run();
  } finally {
    Date.now = realNow;
  }
}

/** Relative string for an instant `offsetMs` away from the fixed clock. */
function relativeAt(offsetMs) {
  return atFixedNow(() => getRelativeTime(NOW + offsetMs));
}

test("MMMM renders the full month name and MMM stays short", () => {
  const january = new Date(2026, 0, 15, 10, 30, 5);
  assert.equal(formatDate(january, "MMMM dd, yyyy"), "January 15, 2026");
  assert.equal(formatDate(january, "MMM dd, yyyy"), "Jan 15, 2026");
  assert.equal(formatDate(january, "MMMM"), "January");
  assert.equal(formatDate(january, "MMM"), "Jan");
  assert.equal(formatDate(january, "MM/yyyy"), "01/2026");
  // Every month, so a single hard-coded full name cannot pass.
  const full = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
  ];
  full.forEach((name, month) => {
    assert.equal(formatDate(new Date(2026, month, 1), "MMMM"), name);
  });
});

test("relative rounding never crosses the top of a band", () => {
  // Just below each band top: stays in the band's unit.
  assert.equal(relativeAt(-(59_999)), "59 seconds ago");
  assert.equal(relativeAt(-(3_599_999)), "59 minutes ago");
  assert.equal(relativeAt(-(86_399_999)), "23 hours ago");
  // Exactly at the band top: rolls over to the next unit.
  assert.equal(relativeAt(-60_000), "1 minute ago");
  assert.equal(relativeAt(-3_600_000), "1 hour ago");
  // `numeric: "auto"` words the single-unit day values; still not a rounded
  // "24 hours ago".
  assert.equal(relativeAt(-86_400_000), "yesterday");
  // Future side is symmetric (never "in 60 seconds").
  assert.equal(relativeAt(59_999), "in 59 seconds");
  assert.equal(relativeAt(3_599_999), "in 59 minutes");
  assert.equal(relativeAt(86_399_999), "in 23 hours");
  assert.equal(relativeAt(60_000), "in 1 minute");
  assert.equal(relativeAt(3_600_000), "in 1 hour");
  assert.equal(relativeAt(86_400_000), "tomorrow");
  // Zero reads as "now".
  assert.equal(relativeAt(0), "now");
});

test("30-day and 365-day boundaries, past and future", () => {
  // Day band top never rounds up to a month.
  assert.equal(relativeAt(-(30 * DAY - 1)), "29 days ago");
  assert.equal(relativeAt(30 * DAY - 1), "in 29 days");
  // Exactly 30 days starts the month band.
  assert.equal(relativeAt(-(30 * DAY)), "last month");
  assert.equal(relativeAt(30 * DAY), "next month");
  // 364 days is 12.13 thirty-day months, but a month band must never say 12.
  assert.equal(relativeAt(-(364 * DAY)), "11 months ago");
  assert.equal(relativeAt(364 * DAY), "in 11 months");
  // One millisecond before a year still clamps to 11 months.
  assert.equal(relativeAt(-(365 * DAY - 1)), "11 months ago");
  assert.equal(relativeAt(365 * DAY - 1), "in 11 months");
  // Exactly 365 days starts the year band.
  assert.equal(relativeAt(-(365 * DAY)), "last year");
  assert.equal(relativeAt(365 * DAY), "next year");
  assert.equal(relativeAt(-(730 * DAY)), "2 years ago");
  assert.equal(relativeAt(730 * DAY), "in 2 years");
});

test("epoch 0 is a real instant, only absent inputs are empty", () => {
  // Epoch 0 used to be swallowed by `if (!dateInput)`.
  assert.notEqual(formatDate(0), "");
  assert.notEqual(formatTime(0), "");
  assert.notEqual(getRelativeTime(0), "");
  // The year token depends on the machine timezone (1970 UTC, 1969 west of
  // it), so pin the instant's year as one of the two honest values.
  assert.match(formatDate(0, "yyyy"), /^(1969|1970)$/);
  assert.equal(atFixedNow(() => getRelativeTime(0)), "56 years ago");
  // A Date object at epoch 0 behaves identically.
  assert.equal(formatDate(new Date(0), "yyyy"), formatDate(0, "yyyy"));

  // Only undefined / null / "" are empty.
  for (const empty of [undefined, null, ""]) {
    assert.equal(formatDate(empty), "");
    assert.equal(formatTime(empty), "");
    assert.equal(getRelativeTime(empty), "");
  }
});
