// Dependency-free date formatting helpers: the shared package keeps no runtime
// dependencies, and these helpers have no active callers yet.

/** Every input shape the helpers accept, including the empty ones. */
type DateInput = string | Date | number | null | undefined;

/**
 * Only a genuinely absent value is "nothing to format". Falsy is not the test:
 * epoch 0 (`new Date(0)`, `0`) is a real instant and used to be swallowed by
 * `if (!dateInput)`.
 */
function isEmptyDateInput(value: DateInput): value is null | undefined | "" {
  return value === undefined || value === null || value === "";
}

function toValidDate(dateInput: DateInput): Date | null {
  if (isEmptyDateInput(dateInput)) return null;
  const date =
    typeof dateInput === "string" || typeof dateInput === "number"
      ? new Date(dateInput)
      : dateInput;
  return Number.isNaN(date.getTime()) ? null : date;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Full names for the `MMMM` token; `MMM` keeps the short array above. */
const MONTHS_FULL = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatTokenized(date: Date, pattern: string): string {
  const hours24 = date.getHours();
  const hours12 = hours24 % 12 || 12;
  return pattern
    .replace(/yyyy/g, String(date.getFullYear()))
    .replace(/yy/g, pad2(date.getFullYear() % 100))
    // MMMM must run BEFORE MMM: the short token would otherwise eat three of
    // the four letters and leave a stray "M" after the short month name.
    .replace(/MMMM/g, MONTHS_FULL[date.getMonth()])
    .replace(/MMM/g, MONTHS[date.getMonth()])
    .replace(/MM/g, pad2(date.getMonth() + 1))
    .replace(/dd/g, pad2(date.getDate()))
    .replace(/hh/g, pad2(hours12))
    .replace(/mm/g, pad2(date.getMinutes()))
    .replace(/ss/g, pad2(date.getSeconds()))
    .replace(/\ba\b/g, hours24 >= 12 ? "PM" : "AM");
}

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

/**
 * Whole units, truncated toward zero. Rounding made the top of every band
 * report the NEXT unit ("60 seconds ago" at 59_999 ms, "60 minutes ago",
 * "12 months ago" at 364 days); truncation keeps a value inside the band that
 * selected it.
 */
function wholeUnits(diffMs: number, unitMs: number): number {
  return Math.trunc(diffMs / unitMs);
}

/**
 * Returns a relative time string (e.g. "5 minutes ago", "in 2 hours").
 */
export function getRelativeTime(dateInput: DateInput): string {
  if (isEmptyDateInput(dateInput)) return "";
  try {
    const date = toValidDate(dateInput);
    if (!date) return String(dateInput);
    const diffMs = date.getTime() - Date.now();
    const abs = Math.abs(diffMs);
    const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    if (abs < MINUTE_MS) return relative.format(wholeUnits(diffMs, SECOND_MS), "second");
    if (abs < HOUR_MS) return relative.format(wholeUnits(diffMs, MINUTE_MS), "minute");
    if (abs < DAY_MS) return relative.format(wholeUnits(diffMs, HOUR_MS), "hour");
    if (abs < MONTH_MS) return relative.format(wholeUnits(diffMs, DAY_MS), "day");
    if (abs < YEAR_MS) {
      // 30-day months outrun a 365-day year: day 364 is 12.13 months. A month
      // band must never say "12 months" (that reads as a year), so the
      // magnitude is clamped to 11 while the year band starts at 365 days.
      const months = wholeUnits(diffMs, MONTH_MS);
      return relative.format(Math.sign(months) * Math.min(11, Math.abs(months)), "month");
    }
    return relative.format(wholeUnits(diffMs, YEAR_MS), "year");
  } catch {
    return String(dateInput);
  }
}

/**
 * Formats a date into a standard readable format (e.g. "MMM dd, yyyy").
 */
export function formatDate(dateInput: DateInput, formatStr = "MMM dd, yyyy"): string {
  if (isEmptyDateInput(dateInput)) return "";
  try {
    const date = toValidDate(dateInput);
    if (!date) return String(dateInput);
    return formatTokenized(date, formatStr);
  } catch {
    return String(dateInput);
  }
}

/**
 * Formats a date into a 12-hour time format (e.g. "02:30 PM").
 */
export function formatTime(dateInput: DateInput, formatStr = "hh:mm a"): string {
  if (isEmptyDateInput(dateInput)) return "";
  try {
    const date = toValidDate(dateInput);
    if (!date) return String(dateInput);
    return formatTokenized(date, formatStr);
  } catch {
    return String(dateInput);
  }
}
