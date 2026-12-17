import { db } from "../../core/firebase";
import { resolveMonthlyFeeRawForBranch } from "../settlements/branchCommercialTerms";
import type { PetpoojaPackaging } from "../petpooja/packaging";
import {
  COURIER_COD_DISABLED_MESSAGE,
  type CodCourierReadiness,
  defaultCourierCodReadiness,
  resolveCourierCodReadiness,
} from "../dispatch/providers/cashCollection";

export {
  DEFAULT_COURIER_COD_READINESS,
  courierCodReady,
  resolveCourierCodReadiness,
} from "../dispatch/providers/cashCollection";

/**
 * Branch pricing config — the single server source of packaging (owner
 * decision 2026-10-31 R5, amended 2026-11-01 P1/P2).
 *
 * Both the pricing engine and `POST /checkout/fees` read packaging through
 * `computePackagingFee`, so the checkout screen and the bill can never
 * disagree. A branch that cannot be read FAILS CLOSED (503) — pricing a bill
 * off default packaging would under/over-charge the customer.
 */

/** Documented default packaging fee, used when Petpooja has given no value. */
export const DEFAULT_PACKAGING_FEE = 15;

/**
 * Per-branch cash-on-delivery switch. Cash is the one payment lane with no
 * gateway receipt, so the branch — not the customer app — decides whether it is
 * offered and up to what order value. Read from
 * `branches/{id}.cashOnDelivery`.
 *
 * FAIL-CLOSED default (launch hardening): a branch that has never configured
 * `cashOnDelivery` does NOT accept cash. The customer client already defaults
 * the cash lane OFF, and the server must not be the looser of the two: an
 * unconfigured branch refuses cash until an operator explicitly turns it on.
 * The ceiling stays documented so an explicitly enabled branch still has a
 * per-order cap.
 */
export const DEFAULT_COD_ENABLED = false;
/** ₹5,000 per order — the documented default ceiling for a cash order. */
export const DEFAULT_COD_MAX_ORDER_VALUE_PAISE = 500_000;

export interface CashOnDeliveryConfig {
  enabled: boolean;
  /** `null` means no ceiling was configured for this branch. */
  maxOrderValuePaise: number | null;
  /**
   * Courier-cash readiness. OFF by default: a COD DELIVERY needs an explicit
   * branch + provider confirmation. Takeaway cash is unaffected.
   */
  courierCod?: CodCourierReadiness;
  /** Server's own explanation for the checkout screen, when cash is blocked. */
  reason?: string | null;
}

export interface BranchPricingConfig {
  /** Effective fee (branch value, else DEFAULT_PACKAGING_FEE). */
  packagingFee: number;
  /** Raw branch `packagingFee` when the doc carries one (fallback source). */
  branchPackagingFee?: number;
  /** Raw Petpooja packaging contract captured by the menu sync (P1). */
  packaging?: PetpoojaPackaging | null;
  /** F1: the branch's fixed monthly fee in paise (default 2500 rupees). */
  monthlyFeePaise: number;
  /** F1: true when `monthlyFee` is negative or non-finite (capture flags it). */
  monthlyFeeInvalid?: boolean;
  /** Owner decision 2026-11-20: per-branch cash-on-delivery switch + cap. */
  cashOnDelivery?: CashOnDeliveryConfig;
}

export const DEFAULT_MONTHLY_FEE_RUPEES = 2500;

/** 60s in-memory branch config cache (royalty/packaging change rarely). */
const branchConfigCache = new Map<string, BranchPricingConfig & { at: number }>();
const BRANCH_CACHE_TTL_MS = 60_000;

function branchConfigUnavailable(reason: string, branchId: string): Error {
  const err: any = new Error("Branch configuration unavailable — cannot calculate pricing");
  err.statusCode = 503;
  err.branchId = branchId;
  err.reason = reason;
  return err;
}

/** The documented default when a branch has never configured cash on delivery. */
export function defaultCashOnDeliveryConfig(): CashOnDeliveryConfig {
  return {
    enabled: DEFAULT_COD_ENABLED,
    maxOrderValuePaise: DEFAULT_COD_MAX_ORDER_VALUE_PAISE,
    courierCod: defaultCourierCodReadiness(),
    reason: null,
  };
}

/**
 * Validates the branch's `cashOnDelivery` block. Pure and total:
 *   absent/null   → documented defaults (COD OFF, default ceiling)
 *   {enabled}     → must be a boolean, else REFUSE
 *   {maxOrderValuePaise} → a positive safe integer, or `null` for no ceiling;
 *                    anything else REFUSES (a bad ceiling is never "unlimited")
 * A refusal throws, and the caller's catch turns it into a fail-closed 503 —
 * the same treatment packaging/royalty misconfiguration gets.
 */
export function resolveCashOnDeliveryConfig(raw: unknown, branchId?: string): CashOnDeliveryConfig {
  if (raw === undefined || raw === null) return defaultCashOnDeliveryConfig();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      `branch cashOnDelivery config is not an object for ${branchId || "(unknown)"} — refusing to price a cash order`
    );
  }
  const block = raw as Record<string, unknown>;
  const enabledRaw = block.enabled;
  if (enabledRaw !== undefined && typeof enabledRaw !== "boolean") {
    throw new Error(
      `branch cashOnDelivery.enabled is not a boolean for ${branchId || "(unknown)"} — refusing to price a cash order`
    );
  }
  const capRaw = block.maxOrderValuePaise;
  let maxOrderValuePaise: number | null = DEFAULT_COD_MAX_ORDER_VALUE_PAISE;
  if (capRaw === null) {
    maxOrderValuePaise = null;
  } else if (capRaw !== undefined) {
    if (
      typeof capRaw !== "number" ||
      !Number.isSafeInteger(capRaw) ||
      capRaw <= 0
    ) {
      throw new Error(
        `branch cashOnDelivery.maxOrderValuePaise is invalid for ${branchId || "(unknown)"} — refusing to price a cash order`
      );
    }
    maxOrderValuePaise = capRaw;
  }
  // Courier readiness is a DELIVERY-only gate. A typo in that block must not
  // make prepaid pricing or takeaway cash fail: log it, leave courier COD OFF,
  // and let the delivery guard refuse only delivery cash.
  let courierCod = defaultCourierCodReadiness();
  try {
    courierCod = resolveCourierCodReadiness(block.courierCod, branchId);
  } catch (err: any) {
    console.error(
      `[checkout] courier COD readiness malformed for ${branchId || "(unknown)"}; delivery cash is OFF`,
      err?.message || err
    );
  }
  return {
    enabled: enabledRaw === undefined ? DEFAULT_COD_ENABLED : enabledRaw,
    maxOrderValuePaise,
    courierCod,
    reason: null,
  };
}

/**
 * The ONE cash-order admission rule, shared by the COD create route and
 * `POST /checkout/fees` so the customer is never offered a cash lane the
 * server will refuse. Returns the refusal as a typed error (409) rather than
 * throwing a bare message: the client shows the server's own sentence.
 */
export function assertCashOnDeliveryAllowed(
  config: CashOnDeliveryConfig | undefined,
  totalPaise: number,
  orderType?: string
): void {
  // Launch policy (owner 2026-11-26): a delivery is online-only. This check
  // precedes every legacy courier flag, so a "ready" branch snapshot can no
  // longer authorise a cash delivery. Counter cash is unaffected.
  //
  // Fail closed on the AMOUNT too: the old test only refused a positive number,
  // so a delivery with an undefined/NaN total skipped the guard and could be
  // authorised as cash. The only delivery allowed past is the server-verified
  // zero-due lane, and its caller (`createCashOrder`) bypasses this guard
  // entirely via `zeroDueOnly`. Therefore ANY delivery that reaches this
  // function is refused — including a 0 or non-finite total.
  if (orderType === "delivery") {
    const err: any = new Error(COURIER_COD_DISABLED_MESSAGE);
    err.statusCode = 409;
    err.code = "COURIER_COD_DISABLED";
    throw err;
  }
  // W5-R5-F1: fail closed on the amount itself, not only the cap. A NaN or
  // negative total used to slip past the `totalPaise > cap` comparison and be
  // admitted as cash. Reject anything that is not a finite, non-negative
  // number before the ceiling check.
  if (typeof totalPaise !== "number" || !Number.isFinite(totalPaise) || totalPaise < 0) {
    const err: any = new Error(
      "We could not verify the order total for cash payment. Please pay online."
    );
    err.statusCode = 409;
    err.code = "COD_AMOUNT_INVALID";
    throw err;
  }
  const effective = config ?? defaultCashOnDeliveryConfig();
  if (effective.enabled !== true) {
    const err: any = new Error(
      "Cash on delivery is not available at this outlet. Please pay online."
    );
    err.statusCode = 409;
    err.code = "COD_UNAVAILABLE";
    throw err;
  }
  const cap = effective.maxOrderValuePaise;
  if (typeof cap === "number" && Number.isFinite(cap) && totalPaise > cap) {
    const err: any = new Error(
      `Cash on delivery is available up to ₹${Math.floor(cap / 100)} for one order. ` +
        "Please pay online for this order, or reduce it."
    );
    err.statusCode = 409;
    err.code = "COD_LIMIT_EXCEEDED";
    err.maxOrderValuePaise = cap;
    throw err;
  }
  // No legacy courier-readiness check remains here: at launch a payable
  // delivery was already refused above, and a verified zero due collects nothing.
}

/**
 * Checkout-facing view of the SAME gate. The create route re-reads the branch
 * config and calls `assertCashOnDeliveryAllowed`, so an advisory flag here can
 * never authorise a cash delivery the create route would refuse.
 */
export function effectiveCashOnDeliveryForCheckout(
  config: CashOnDeliveryConfig | undefined,
  orderType?: string
): CashOnDeliveryConfig {
  const effective = config ?? defaultCashOnDeliveryConfig();
  const branchOff = effective.enabled !== true;
  // The advertised flag follows the same launch rule as the create guard:
  // delivery cash is OFF even when legacy courier flags say ready.
  const courierOff = orderType === "delivery";
  if (!branchOff && !courierOff) {
    return { enabled: true, maxOrderValuePaise: effective.maxOrderValuePaise };
  }
  return {
    enabled: false,
    maxOrderValuePaise: effective.maxOrderValuePaise,
    reason: branchOff
      ? "Cash on delivery is not available at this outlet. Please pay online."
      : COURIER_COD_DISABLED_MESSAGE,
  };
}


/**
 * Resolves royalty/packaging for a branch. `branchId` absent or no datastore
 * yields the documented defaults (callers flag that separately).
 *
 * `opts.fresh` bypasses the 60s cache. `POST /checkout/fees` reads the branch
 * document live (it needs the outlet gate and COD from the same snapshot), so a
 * cached pricing read would let the checkout screen quote a NEW packaging fee
 * while the bill charged the OLD one for up to a minute. The pricing engine
 * therefore resolves with `{ fresh: true }`; the cache remains for callers that
 * only need a stable, cheap config.
 */
export async function resolveBranchPricingConfig(
  branchId?: string,
  opts?: { fresh?: boolean }
): Promise<BranchPricingConfig> {
  if (!branchId || !db || typeof db.collection !== "function") {
    return {
      packagingFee: DEFAULT_PACKAGING_FEE,
      monthlyFeePaise: DEFAULT_MONTHLY_FEE_RUPEES * 100,
      cashOnDelivery: defaultCashOnDeliveryConfig(),
    };
  }

  const cached = opts?.fresh ? undefined : branchConfigCache.get(branchId);
  if (cached && Date.now() - cached.at < BRANCH_CACHE_TTL_MS) {
    return {
      packagingFee: cached.packagingFee,
      branchPackagingFee: cached.branchPackagingFee,
      packaging: cached.packaging ?? null,
      monthlyFeePaise: cached.monthlyFeePaise,
      ...(cached.monthlyFeeInvalid ? { monthlyFeeInvalid: true } : {}),
      ...(cached.cashOnDelivery ? { cashOnDelivery: cached.cashOnDelivery } : {}),
    };
  }

  try {
    const branchSnap = await db.collection("branches").doc(branchId).get();
    if (!branchSnap.exists) {
      // Fail-closed: a branchId that resolves to no branch doc (new outlet not
      // yet onboarded, deleted branch) must NOT fall back to default
      // royalty/packaging — that silently misprices the order and drifts the
      // Route split.
      const { captureErrorSnapshot } = await import("../../core/errors");
      await captureErrorSnapshot({
        source: "payments",
        severity: "p0_critical",
        message: `branch doc missing for ${branchId} — cannot price without verified royalty/packaging`,
        branchId,
      });
      throw branchConfigUnavailable("BRANCH_DOC_MISSING", branchId);
    }

    const branchData = branchSnap.data() as any;
    const config: BranchPricingConfig = {
      packagingFee: DEFAULT_PACKAGING_FEE,
      monthlyFeePaise: DEFAULT_MONTHLY_FEE_RUPEES * 100,
    };

    // COD switch + cap. Absent → the documented defaults (COD OFF, ₹5,000 cap):
    // an unconfigured branch must refuse cash, matching the customer client.
    // Present but malformed → REFUSE (throw, caught below as
    // BRANCH_CONFIG_UNREADABLE): a typo in a money ceiling must never be read
    // as "unlimited", and a non-boolean switch must never be guessed at.
    config.cashOnDelivery = resolveCashOnDeliveryConfig(branchData?.cashOnDelivery, branchId);

    // F1: the fixed monthly fee (rupees). STEP 1 dual-read: a value in
    // `branch_secrets/{branchId}` wins; otherwise the branch document value
    // stands. Absent → 2500; 0 is valid and means no fee; negative/non-finite
    // is recorded as invalid (capture flags it for manual settlement) — it
    // never blocks the customer's checkout. A secrets read ERROR propagates
    // (fail closed, caught below as BRANCH_CONFIG_UNREADABLE): a fee must
    // never be guessed from a different document.
    const { raw: monthlyFeeRaw } = await resolveMonthlyFeeRawForBranch(branchId, branchData);
    if (monthlyFeeRaw !== undefined && monthlyFeeRaw !== null) {
      const rupees = typeof monthlyFeeRaw === "number" ? monthlyFeeRaw : Number(monthlyFeeRaw);
      if (!Number.isFinite(rupees) || rupees < 0) {
        config.monthlyFeeInvalid = true;
      } else {
        config.monthlyFeePaise = Math.round(rupees * 100);
      }
    }
    if (typeof branchData?.packagingFee === "number") {
      // Same bound: a negative or non-finite packaging fee must never credit
      // the customer, and a NaN would poison the total.
      const pf = branchData.packagingFee;
      if (!Number.isFinite(pf) || pf < 0) {
        throw new Error(
          `branch packagingFee ${String(pf)} is invalid for ${branchId} — refusing to price`
        );
      }
      config.packagingFee = pf;
      config.branchPackagingFee = pf;
    }
    // P1: the Petpooja contract captured by the menu sync. Stored raw + an
    // `understood` flag; computePackagingFee decides how to use it.
    config.packaging = branchData?.packaging ?? null;

    branchConfigCache.set(branchId, { at: Date.now(), ...config });
    return config;
  } catch (err: any) {
    // Fail-closed: branch config determines royalty split (money-critical).
    // Using defaults would silently change the 95/5 split — must fail instead.
    if (err?.statusCode === 503) throw err;
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot({
      source: "payments",
      severity: "p0_critical",
      message: `branch config read failed for ${branchId} — cannot price without verified royalty/packaging`,
      branchId,
      errorStack: err?.stack,
    });
    throw branchConfigUnavailable("BRANCH_CONFIG_UNREADABLE", branchId);
  }
}

/** Test seam: the cache survives between suites otherwise. */
export function clearBranchPricingCache(): void {
  branchConfigCache.clear();
}

export interface ComputePackagingFeeInput {
  packaging?: PetpoojaPackaging | null;
  /** Raw branch fallback (`branches/{id}.packagingFee`), if the doc has one. */
  branchFee?: number;
  orderType: "delivery" | "takeaway" | "dinein";
  /** Logging only. */
  branchId?: string;
}

/** Dedupe the misconfiguration warning per branch (checkout is a hot path). */
const packagingWarningAt = new Map<string, number>();
const PACKAGING_WARNING_TTL_MS = 10 * 60 * 1000;

/**
 * Records a packaging value we refused to interpret, exactly as the contract
 * requires: raw values on `petpooja_sync_logs` + a medium-severity snapshot.
 * Never throws — a logging problem must not fail a checkout.
 */
async function warnUnusablePackaging(input: ComputePackagingFeeInput): Promise<void> {
  const packaging = input.packaging;
  const raw = {
    applicable_on: packaging?.applicableOn ?? null,
    charge: packaging?.charge ?? null,
    charge_type: packaging?.chargeType ?? null,
  };
  // One warning per (branch, raw value): a changed value warns again, an
  // unchanged misconfiguration does not spam the hot checkout path.
  const key = `${input.branchId || "(unknown)"}|${String(raw.applicable_on)}|${String(
    raw.charge_type
  )}|${String(raw.charge)}`;
  const last = packagingWarningAt.get(key) || 0;
  if (Date.now() - last < PACKAGING_WARNING_TTL_MS) return;
  packagingWarningAt.set(key, Date.now());

  const message = `Petpooja packaging not understood for branch ${
    input.branchId || "(unknown)"
  } (applicable_on=${String(raw.applicable_on)}, charge=${String(
    raw.charge
  )}, charge_type=${String(
    raw.charge_type
  )}) — falling back to ${input.branchFee ?? DEFAULT_PACKAGING_FEE}`;

  console.warn(`[Packaging] ${message}`);
  try {
    if (db && typeof db.collection === "function") {
      await db.collection("petpooja_sync_logs").doc().set({
        storeId: input.branchId || "(unknown)",
        storeName: input.branchId || "(unknown)",
        scope: "PACKAGING",
        status: "PACKAGING_FALLBACK",
        version: "live",
        packagingRaw: raw,
        packagingUnderstood: false,
        message,
        createdAt: (await import("firebase-admin/firestore")).FieldValue.serverTimestamp(),
        simulated: false,
        source: "computePackagingFee",
      });
    }
  } catch (err: any) {
    console.warn("[Packaging] fallback log write failed (non-blocking):", err?.message || err);
  }
  try {
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message,
      branchId: input.branchId,
    });
  } catch {
    // non-blocking
  }
}

export interface PackagingFeeDecision {
  /** The fee to charge. Always finite and >= 0. */
  fee: number;
  /**
   * True ONLY when a Petpooja contract was present but not understood, so a
   * fallback fee was used. `computePackagingFee` warns on it; a transactional
   * caller records it after commit instead.
   */
  usedFallback: boolean;
}

/** Branch fee when usable, else the documented default (D8). */
function fallbackPackagingFee(branchFee: number | undefined): number {
  const fee = Number(branchFee);
  if (Number.isFinite(fee) && fee >= 0) return fee;
  return DEFAULT_PACKAGING_FEE;
}

/**
 * P2 (corrected 2026-11-01): ONE documented rule, as a PURE decision.
 *
 *   dine-in                      → 0
 *   applicableOn "ORDER" with a blank chargeType and a finite charge → charge
 *                                   (a 0 charge is honoured, never defaulted)
 *   applicableOn "NONE" with a blank chargeType and a 0 charge → 0
 *   anything else (ITEM, F, FIXED, percentages, unknown values, no consistent
 *   charge)                      → understood:false: branch fee, then the ₹15
 *                                   default, plus usedFallback:true. Never a guess.
 *   no Petpooja data at all      → branch fee, then the default (D8)
 *
 * No logging, no Firestore, no cache: this is the half a Firestore transaction
 * can call. `computePackagingFee` delegates here and warns when usedFallback,
 * so the checkout engine and the transactional seam share one rule.
 */
export function resolvePackagingFeeSnapshot(
  input: ComputePackagingFeeInput
): PackagingFeeDecision {
  if (input.orderType === "dinein") return { fee: 0, usedFallback: false };

  const packaging = input.packaging;
  if (packaging) {
    const applicableOn = String(packaging.applicableOn || "").trim().toUpperCase();
    const chargeType = String(packaging.chargeType ?? "").trim().toUpperCase();
    const charge = Number(packaging.charge);
    const chargeOk = Number.isFinite(charge) && charge >= 0;

    if (packaging.understood === true && applicableOn === "NONE" && chargeType === "" && packaging.charge === 0) {
      return { fee: 0, usedFallback: false };
    }

    if (packaging.understood === true && applicableOn === "ORDER" && chargeType === "" && chargeOk) {
      return { fee: Math.round(charge * 100) / 100, usedFallback: false };
    }

    return { fee: fallbackPackagingFee(input.branchFee), usedFallback: true };
  }

  return { fee: fallbackPackagingFee(input.branchFee), usedFallback: false };
}

/**
 * Live wrapper: same decision, plus the non-blocking misconfiguration warning
 * (raw values on `petpooja_sync_logs` + a medium snapshot) and its dedupe.
 */
export async function computePackagingFee(
  input: ComputePackagingFeeInput
): Promise<number> {
  const decision = resolvePackagingFeeSnapshot(input);
  if (decision.usedFallback) await warnUnusablePackaging(input);
  return decision.fee;
}
