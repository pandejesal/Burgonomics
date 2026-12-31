import { BlockedConfigurationError } from "./blockedConfiguration";

export { BlockedConfigurationError };

/**
 * Allocate an already-authoritative GST total; never recalculate its rate/base.
 *
 * Refusals are typed `BlockedConfigurationError` (pre-POST, deterministic):
 * orderPush parks them `blocked_configuration` without burning a retry.
 */
export function allocatePetpoojaTax(amount: number, weights: number[]): number[] {
  if (!Number.isFinite(amount) || amount < 0 ||
      weights.some((weight) => !Number.isFinite(weight) || weight < 0)) {
    throw new BlockedConfigurationError("Invalid Petpooja tax allocation input");
  }
  let total: number;
  try {
    total = taxAmountToPaise(amount);
  } catch (error) {
    if (error instanceof InvalidPetpoojaTaxAmountError) {
      throw new BlockedConfigurationError("Invalid Petpooja tax allocation input");
    }
    throw error;
  }
  if (!Number.isSafeInteger(total)) {
    throw new BlockedConfigurationError("Invalid Petpooja tax allocation input");
  }
  if (total === 0) return weights.map(() => 0);
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  if (!Number.isFinite(weightTotal) || weightTotal <= 0) {
    throw new BlockedConfigurationError("Positive Petpooja GST requires representable item/tax weights");
  }
  const exact = weights.map((weight) => (total * (weight / weightTotal)));
  const minor = exact.map(Math.floor);
  const remainderOrder = exact.map((value, index) => ({ index, fraction: value - minor[index] }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  const remaining = total - minor.reduce((sum, value) => sum + value, 0);
  for (let i = 0; i < remaining; i++) minor[remainderOrder[i % remainderOrder.length].index]++;
  return minor.map((value) => value / 100);
}

/**
 * A serialized Petpooja tax amount was missing, non-numeric, negative or
 * non-finite. Keeps its own `code` for existing callers, but is a
 * `BlockedConfigurationError` subtype so the orderPush structural predicate
 * recognises it structurally (instanceof/code/flag), never by message text.
 */
export class InvalidPetpoojaTaxAmountError extends BlockedConfigurationError {
  readonly code = "INVALID_PETPOOJA_TAX_AMOUNT";
  constructor(amount: unknown) {
    super(`Invalid Petpooja tax amount: ${typeof amount === "string" ? JSON.stringify(amount) : String(amount)}`);
    this.name = "InvalidPetpoojaTaxAmountError";
  }
}

/**
 * Convert a validated amount to paise via its decimal string form, rounding
 * half-up. Float multiplication would send 1.005 to 100 paise (100.4999...),
 * and adding Number.EPSILON cannot recover the lost half-paise.
 */
export function taxAmountToPaise(amount: unknown): number {
  let representation: string;
  if (typeof amount === "number") {
    if (!Number.isFinite(amount) || amount < 0) throw new InvalidPetpoojaTaxAmountError(amount);
    representation = String(amount);
  } else if (typeof amount === "string") {
    representation = amount.trim();
    const numeric = representation === "" ? NaN : Number(representation);
    if (!Number.isFinite(numeric) || numeric < 0) throw new InvalidPetpoojaTaxAmountError(amount);
  } else {
    throw new InvalidPetpoojaTaxAmountError(amount);
  }
  const match = /^\+?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(representation);
  if (!match) throw new InvalidPetpoojaTaxAmountError(amount);
  const fraction = match[2] ?? match[3] ?? "";
  const digits = (match[1] ?? "") + fraction;
  const mantissa = BigInt(digits === "" ? "0" : digits);
  if (mantissa === 0n) return 0;
  // paise = mantissa * 10^exponent, rounded half-up when exponent is negative.
  const exponent = Number(match[4] ?? 0) - fraction.length + 2;
  let paise: bigint;
  if (exponent >= 0) {
    paise = mantissa * 10n ** BigInt(exponent);
  } else if (-exponent > digits.length + 1) {
    paise = 0n; // divisor exceeds twice the mantissa, so it rounds to zero.
  } else {
    const divisor = 10n ** BigInt(-exponent);
    const quotient = mantissa / divisor;
    paise = (mantissa % divisor) * 2n >= divisor ? quotient + 1n : quotient;
  }
  if (paise > BigInt(Number.MAX_SAFE_INTEGER)) throw new InvalidPetpoojaTaxAmountError(amount);
  return Number(paise);
}

/** Summary rows must be the sum of the exact serialized item-tax amounts. */
export function sumPetpoojaItemTax(
  items: Array<{ item_tax?: Array<{ id: string; amount: string | number }> }>,
  taxId: string
): number {
  return items.reduce((sum, item) => sum + (item.item_tax || []).reduce((subtotal, row) =>
    subtotal + (row.id === taxId ? taxAmountToPaise(row.amount) : 0), 0), 0) / 100;
}
