import * as crypto from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import { db as defaultDb } from "../../core/firebase";
import { BRANCH_SECRETS } from "../branches/branchSecrets";
import type { RazorpayXPayoutClient } from "./payoutClient";

/**
 * Ensures a RazorpayX Contact and Bank Fund Account exist for a franchise
 * branch, reading bank details exclusively from `branch_secrets/{branchId}`
 * (brand-only rules) and persisting `fundAccountId` back to `branch_secrets`.
 *
 * Re-creates the fund account whenever `ifsc` or `accountNumber` changes
 * compared to the synced fingerprint (or when `bankUpdatedAt` is newer than the
 * last sync). Never logs raw account numbers or IFSCs.
 */

const IFSC_REGEX = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_NUMBER_REGEX = /^[0-9]{6,22}$/;

export interface BeneficiarySnapshot {
  beneficiaryName: string;
  ifsc: string;
  accountNumberMasked: string;
  accountNumberLast4: string;
  fundAccountId: string;
  contactId: string | null;
  bankUpdatedAtMs: number | null;
}

export interface EnsureFundAccountResult {
  contactId: string | null;
  fundAccountId: string;
  created: boolean;
  recreatedReason?: "missing" | "bank_changed" | "bank_updated_after_sync";
  beneficiary: BeneficiarySnapshot;
  /** Bank details snapshotted for this ensure call; re-checked inside the payout claim. */
  bankFingerprint: string;
}

export class FundAccountError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, message: string, statusCode = 409) {
    super(message);
    this.name = "FundAccountError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function maskAccountNumber(accountNumber: string): {
  masked: string;
  last4: string;
} {
  const clean = String(accountNumber || "").trim();
  const last4 = clean.length >= 4 ? clean.slice(-4) : clean;
  if (clean.length <= 4) {
    return { masked: "****", last4 };
  }
  return {
    masked: `${"*".repeat(Math.max(4, clean.length - 4))}${last4}`,
    last4,
  };
}

export function computeBankFingerprint(ifsc: string, accountNumber: string): string {
  const normalizedIfsc = String(ifsc || "").trim().toUpperCase();
  const normalizedAcct = String(accountNumber || "").trim();
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([normalizedIfsc, normalizedAcct]))
    .digest("hex");
}

function toMillis(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  const candidate = value as { toMillis?: () => number; toDate?: () => Date; seconds?: number };
  if (typeof candidate?.toMillis === "function") {
    const ms = Number(candidate.toMillis());
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof candidate?.toDate === "function") {
    const ms = candidate.toDate().getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  if (typeof candidate?.seconds === "number" && Number.isFinite(candidate.seconds)) {
    return Math.round(candidate.seconds * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export async function ensureBranchFundAccount(params: {
  branchId: string;
  client: RazorpayXPayoutClient;
  db?: any;
  now?: number;
}): Promise<EnsureFundAccountResult> {
  const { branchId, client } = params;
  const firestore = params.db ?? defaultDb;
  const now = typeof params.now === "number" && Number.isFinite(params.now) ? params.now : Date.now();

  if (!branchId || typeof branchId !== "string") {
    throw new FundAccountError("PAYOUT_BRANCH_REQUIRED", "branchId is required", 400);
  }

  const secretsRef = firestore.collection(BRANCH_SECRETS).doc(branchId);
  const secretsSnap = await secretsRef.get();
  if (!secretsSnap?.exists) {
    throw new FundAccountError(
      "PAYOUT_BANK_DETAILS_MISSING",
      `Branch ${branchId} has no bank details configured in ${BRANCH_SECRETS}`,
      409
    );
  }
  const secrets = (secretsSnap.data?.() || {}) as Record<string, any>;

  const beneficiaryName =
    typeof secrets.beneficiaryName === "string" ? secrets.beneficiaryName.trim() : "";
  const accountNumber =
    typeof secrets.accountNumber === "string"
      ? secrets.accountNumber.replace(/\s+/g, "").trim()
      : "";
  const ifsc =
    typeof secrets.ifsc === "string" ? secrets.ifsc.trim().toUpperCase() : "";

  if (!beneficiaryName || !accountNumber || !ifsc) {
    throw new FundAccountError(
      "PAYOUT_BANK_DETAILS_MISSING",
      `Branch ${branchId} is missing required bank details (beneficiaryName, accountNumber, ifsc)`,
      409
    );
  }
  if (!IFSC_REGEX.test(ifsc)) {
    throw new FundAccountError(
      "PAYOUT_BANK_DETAILS_INVALID",
      `Branch ${branchId} has an invalid IFSC format`,
      409
    );
  }
  if (!ACCOUNT_NUMBER_REGEX.test(accountNumber)) {
    throw new FundAccountError(
      "PAYOUT_BANK_DETAILS_INVALID",
      `Branch ${branchId} has an invalid bank account number format`,
      409
    );
  }

  const bankUpdatedAtMs = toMillis(secrets.bankUpdatedAt);
  const syncedAtMs = toMillis(secrets.fundAccountSyncedAtMs);
  const existingFundAccountId =
    typeof secrets.fundAccountId === "string" ? secrets.fundAccountId.trim() : "";
  const existingContactId =
    typeof secrets.razorpayxContactId === "string" && secrets.razorpayxContactId.trim()
      ? secrets.razorpayxContactId.trim()
      : typeof secrets.contactId === "string" && secrets.contactId.trim()
        ? secrets.contactId.trim()
        : "";
  const storedFingerprint =
    typeof secrets.fundAccountFingerprint === "string"
      ? secrets.fundAccountFingerprint.trim()
      : "";
  const currentFingerprint = computeBankFingerprint(ifsc, accountNumber);

  const { masked, last4 } = maskAccountNumber(accountNumber);

  let recreatedReason: "missing" | "bank_changed" | "bank_updated_after_sync" | undefined;
  if (!existingFundAccountId) {
    recreatedReason = "missing";
  } else if (storedFingerprint) {
    if (storedFingerprint !== currentFingerprint) {
      recreatedReason = "bank_changed";
    }
  } else if (bankUpdatedAtMs !== null && syncedAtMs !== null && bankUpdatedAtMs > syncedAtMs) {
    recreatedReason = "bank_updated_after_sync";
  }

  if (!recreatedReason && existingFundAccountId) {
    // Reuse existing fundAccountId, and if it predated fingerprint tracking,
    // keep it without altering bank details.
    return {
      contactId: existingContactId || null,
      fundAccountId: existingFundAccountId,
      created: false,
      bankFingerprint: currentFingerprint,
      beneficiary: {
        beneficiaryName,
        ifsc,
        accountNumberMasked: masked,
        accountNumberLast4: last4,
        fundAccountId: existingFundAccountId,
        contactId: existingContactId || null,
        bankUpdatedAtMs,
      },
    };
  }

  // Optional non-sensitive contact enrichment from secrets or branch doc.
  let contactEmail =
    typeof secrets.contactEmail === "string" && secrets.contactEmail.trim()
      ? secrets.contactEmail.trim()
      : undefined;
  let contactPhone =
    typeof secrets.contactPhone === "string" && secrets.contactPhone.trim()
      ? secrets.contactPhone.trim()
      : undefined;

  if (!contactEmail || !contactPhone) {
    try {
      const branchSnap = await firestore.collection("branches").doc(branchId).get();
      if (branchSnap?.exists) {
        const branchData = (branchSnap.data?.() || {}) as Record<string, any>;
        if (!contactEmail && typeof branchData.email === "string" && branchData.email.trim()) {
          contactEmail = branchData.email.trim();
        }
        if (!contactPhone && typeof branchData.phone === "string" && branchData.phone.trim()) {
          contactPhone = branchData.phone.trim();
        }
      }
    } catch {
      // Optional contact metadata only; do not fail if branch contact fields are absent.
    }
  }

  let contactId = existingContactId;
  if (!contactId) {
    const contact = await client.createContact({
      name: beneficiaryName,
      type: "vendor",
      reference_id: branchId,
      ...(contactEmail ? { email: contactEmail } : {}),
      ...(contactPhone ? { contact: contactPhone } : {}),
      notes: { branchId },
    });
    contactId = contact.id;
    // Persist contactId immediately so a downstream fund_account failure
    // does not orphan/duplicate contacts on retry.
    await secretsRef.set(
      {
        razorpayxContactId: contactId,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  const fundAccount = await client.createFundAccount({
    contact_id: contactId,
    account_type: "bank_account",
    bank_account: {
      name: beneficiaryName,
      ifsc,
      account_number: accountNumber,
    },
  });

  await secretsRef.set(
    {
      fundAccountId: fundAccount.id,
      razorpayxContactId: contactId,
      fundAccountFingerprint: currentFingerprint,
      fundAccountSyncedAtMs: now,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  return {
    contactId,
    fundAccountId: fundAccount.id,
    created: true,
    recreatedReason,
    bankFingerprint: currentFingerprint,
    beneficiary: {
      beneficiaryName,
      ifsc,
      accountNumberMasked: masked,
      accountNumberLast4: last4,
      fundAccountId: fundAccount.id,
      contactId,
      bankUpdatedAtMs,
    },
  };
}
