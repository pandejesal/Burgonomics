import { z } from "zod";
import { db } from "../../core/firebase";
import { writeAuditLog } from "../audit/auditLog";
import {
  loadBranchBankDetails,
  maskAccountNumber,
  writeBranchBankDetails,
} from "./branchSecrets";

/**
 * Franchise bank identity — STORAGE ONLY.
 *
 * Owner decision: franchises will eventually be paid through RazorpayX
 * payouts, and ONLY the brand may read or change their bank details. This
 * module does NOT create fund accounts, call RazorpayX, or touch settlement
 * math. It stores validated values in the brand-only
 * `branch_secrets/{branchId}` document and hands back a MASKED view.
 *
 * A client cannot write these fields to `branches` (rules denylist + mirror
 * strip); the only legitimate path is the brand-gated HTTP endpoint in
 * `src/index.ts`, which reaches this module after auth/role/body validation.
 */

/** Indian IFSC: four letters, a literal zero, six alphanumerics. */
const IFSC = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, "Invalid IFSC")
  .transform((value) => value.toUpperCase());

/** Indian account numbers are 9-18 digits; whitespace and separators are refused. */
const ACCOUNT_NUMBER = z
  .string()
  .trim()
  .regex(/^\d{9,18}$/, "Account number must be 9-18 digits only");

const BRANCH_ID = z.string().trim().min(1).max(128);

export const branchBankDetailsSchema = z
  .object({
    branchId: BRANCH_ID,
    beneficiaryName: z.string().trim().min(1).max(120),
    accountNumber: ACCOUNT_NUMBER,
    ifsc: IFSC,
  })
  .strict();

export type BranchBankDetailsBody = z.infer<typeof branchBankDetailsSchema>;

export const branchBankDetailsQuerySchema = z
  .object({ branchId: BRANCH_ID })
  .strict();

/** The ONLY wire shape for bank details: no full account number, ever. */
export interface PublicBranchBankDetails {
  branchId: string;
  beneficiaryName: string;
  ifsc: string;
  accountNumberMasked: string;
  fundAccountId?: string;
  bankUpdatedAt?: unknown;
}

export class BranchBankDetailsError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "BranchBankDetailsError";
  }
}

async function assertBranchExists(branchId: string): Promise<void> {
  const snap = await db.collection("branches").doc(branchId).get();
  if (!snap?.exists) {
    throw new BranchBankDetailsError(404, "BRANCH_NOT_FOUND", "Unknown branch");
  }
}

interface BankViewSource {
  beneficiaryName: string;
  accountNumber: string;
  ifsc: string;
  fundAccountId?: string | null;
  bankUpdatedAt?: unknown;
}

function publicView(branchId: string, stored: BankViewSource): PublicBranchBankDetails {
  const view: PublicBranchBankDetails = {
    branchId,
    beneficiaryName: stored.beneficiaryName,
    ifsc: stored.ifsc,
    accountNumberMasked: maskAccountNumber(stored.accountNumber),
  };
  // Only include a real binding; nulls and empty strings are omitted.
  if (typeof stored.fundAccountId === "string" && stored.fundAccountId) {
    view.fundAccountId = stored.fundAccountId;
  }
  if (stored.bankUpdatedAt !== undefined && stored.bankUpdatedAt !== null) {
    view.bankUpdatedAt = stored.bankUpdatedAt;
  }
  return view;
}

/** Brand caller stores a NEW account. Stale fund-account bindings are cleared. */
export async function setBranchBankDetails(
  input: BranchBankDetailsBody,
  actorUid: string
): Promise<PublicBranchBankDetails> {
  if (!actorUid || typeof actorUid !== "string") {
    throw new BranchBankDetailsError(401, "UNAUTHORIZED", "Unauthorized: Actor uid required");
  }
  await assertBranchExists(input.branchId);
  await writeBranchBankDetails(
    input.branchId,
    {
      beneficiaryName: input.beneficiaryName,
      accountNumber: input.accountNumber,
      ifsc: input.ifsc,
    },
    actorUid
  );

  // The audit row is deliberately response-shaped: IFSC + mask only. The full
  // account number never reaches a log, an audit document, or a client.
  await writeAuditLog({
    actorUid,
    action: "branch_bank_details_updated",
    targetType: "branch_secrets",
    targetId: input.branchId,
    metadata: {
      ifsc: input.ifsc,
      accountNumberMasked: maskAccountNumber(input.accountNumber),
      bankUpdatedByUid: actorUid,
    },
  });

  return publicView(input.branchId, {
    beneficiaryName: input.beneficiaryName,
    accountNumber: input.accountNumber,
    ifsc: input.ifsc,
  });
}

/** Brand caller reads the masked view. Unknown branch and partial data refuse. */
export async function getBranchBankDetails(
  branchId: string
): Promise<PublicBranchBankDetails> {
  await assertBranchExists(branchId);
  const stored = await loadBranchBankDetails(branchId);
  if (!stored) {
    throw new BranchBankDetailsError(404, "BANK_DETAILS_NOT_FOUND", "No bank details for branch");
  }
  return publicView(branchId, stored);
}
