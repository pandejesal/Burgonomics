/**
 * Shared typed marker for deterministic, pre-POST KOT configuration/data
 * refusals (`blocked_configuration`).
 *
 * The financial and tax helpers (`financials.ts`, `taxAmounts.ts`) run before
 * any byte leaves this process, so a failure there can never have printed a
 * ticket: the orderPush catch can safely park the order for an operator
 * (`blocked_configuration`, retry budget untouched) instead of feeding it to
 * the retry worker. Recognition is structural — the class, its `code`, or the
 * `blockedConfiguration` flag — never a brittle message-text match.
 */

export const BLOCKED_CONFIGURATION_CODE = "BLOCKED_CONFIGURATION";

export class BlockedConfigurationError extends Error {
  // Widened to `string` so typed subclasses (e.g. the invalid-tax-amount
  // error) can carry their own more specific code while staying in the family.
  readonly code: string = BLOCKED_CONFIGURATION_CODE;
  readonly blockedConfiguration = true;

  constructor(message: string) {
    super(message.startsWith("BLOCKED_CONFIGURATION:") ? message : `BLOCKED_CONFIGURATION: ${message}`);
    this.name = "BlockedConfigurationError";
  }
}

/** True for every typed deterministic pre-POST refusal in this class. */
export function isBlockedConfigurationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { code?: unknown; blockedConfiguration?: unknown };
  return (
    candidate instanceof BlockedConfigurationError ||
    candidate.blockedConfiguration === true ||
    candidate.code === BLOCKED_CONFIGURATION_CODE ||
    candidate.code === "INVALID_PETPOOJA_TAX_AMOUNT"
  );
}
