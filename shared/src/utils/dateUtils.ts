// Dependency-free date formatting helpers: the shared package keeps no runtime
// dependencies, and these helpers have no active callers yet.

function toValidDate(dateInput: string | Date | number): Date | null {
  if (!dateInput) return null;
  const date =
    typeof dateInput === "string" || typeof dateInput === "number"
      ? new Date(dateInput)
      : dateInput;
  return Number.isNaN(date.getTime()) ? null : date;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatTokenized(date: Date, pattern: string): string {
  const hours24 = date.getHours();
  const hours12 = hours24 % 12 || 12;
  return pattern
    .replace(/yyyy/g, String(date.getFullYear()))
    .replace(/yy/g, pad2(date.getFullYear() % 100))
    .replace(/MMMM/g, MONTHS[date.getMonth()])
    .replace(/MMM/g, MONTHS[date.getMonth()])
    .replace(/MM/g, pad2(date.getMonth() + 1))
    .replace(/dd/g, pad2(date.getDate()))
    .replace(/hh/g, pad2(hours12))
    .replace(/mm/g, pad2(date.getMinutes()))
    .replace(/ss/g, pad2(date.getSeconds()))
    .replace(/\ba\b/g, hours24 >= 12 ? "PM" : "AM");
}

/**
 * Returns a relative time string (e.g. "5 minutes ago", "in 2 hours").
 */
export function getRelativeTime(dateInput: string | Date | number): string {
  if (!dateInput) return "";
  try {
    const date = toValidDate(dateInput);
    if (!date) return String(dateInput);
    const diffMs = date.getTime() - Date.now();
    const abs = Math.abs(diffMs);
    const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
    if (abs < 60_000) return relative.format(Math.round(diffMs / 1000), "second");
    if (abs < 3_600_000) return relative.format(Math.round(diffMs / 60_000), "minute");
    if (abs < 86_400_000) return relative.format(Math.round(diffMs / 3_600_000), "hour");
    if (abs < 2_592_000_000) return relative.format(Math.round(diffMs / 86_400_000), "day");
    if (abs < 31_536_000_000) return relative.format(Math.round(diffMs / 2_592_000_000), "month");
    return relative.format(Math.round(diffMs / 31_536_000_000), "year");
  } catch {
    return String(dateInput);
  }
}

/**
 * Formats a date into a standard readable format (e.g. "MMM dd, yyyy").
 */
export function formatDate(dateInput: string | Date | number, formatStr = "MMM dd, yyyy"): string {
  if (!dateInput) return "";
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
export function formatTime(dateInput: string | Date | number, formatStr = "hh:mm a"): string {
  if (!dateInput) return "";
  try {
    const date = toValidDate(dateInput);
    if (!date) return String(dateInput);
    return formatTokenized(date, formatStr);
  } catch {
    return String(dateInput);
  }
}
