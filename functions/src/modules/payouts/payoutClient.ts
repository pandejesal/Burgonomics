import * as https from "node:https";
import { assertPayoutsConfigured, config } from "../../config/env";

/**
 * RazorpayX Payouts HTTP client.
 *
 * Copies the raw `https.request` transport and definite-versus-uncertain
 * failure classification pattern from `modules/payments/razorpay.service.ts`
 * (`postRefundWithIdempotency` / `classifyRefundFailure`).
 */

export interface RazorpayXRequest {
  method: "GET" | "POST";
  path: string;
  headers: Record<string, string>;
  body?: string;
}

export interface RazorpayXResponse {
  statusCode: number;
  bodyText: string;
}

export type RazorpayXTransport = (req: RazorpayXRequest) => Promise<RazorpayXResponse>;

export interface RazorpayXContactPayload {
  name: string;
  type?: "vendor" | "employee" | "customer" | "self";
  reference_id?: string;
  email?: string;
  contact?: string;
  notes?: Record<string, string>;
}

export interface RazorpayXContactResponse {
  id: string;
  entity?: string;
  name?: string;
  type?: string;
  reference_id?: string;
  active?: boolean;
}

export interface RazorpayXFundAccountPayload {
  contact_id: string;
  account_type: "bank_account";
  bank_account: {
    name: string;
    ifsc: string;
    account_number: string;
  };
}

export interface RazorpayXFundAccountResponse {
  id: string;
  entity?: string;
  contact_id?: string;
  account_type?: string;
  active?: boolean;
  bank_account?: {
    ifsc?: string;
    bank_name?: string;
    name?: string;
    account_number?: string;
  };
}

export type RazorpayXPayoutMode = "IMPS" | "NEFT" | "RTGS" | "UPI";

export interface RazorpayXPayoutPayload {
  account_number: string;
  fund_account_id: string;
  amount: number;
  currency: "INR";
  mode: RazorpayXPayoutMode;
  purpose: "payout";
  queue_if_low_balance: boolean;
  reference_id: string;
  narration?: string;
  notes?: Record<string, string>;
}

export interface RazorpayXPayoutEntity {
  id: string;
  entity?: string;
  fund_account_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  purpose?: string;
  utr?: string | null;
  mode?: string;
  reference_id?: string | null;
  narration?: string | null;
  failure_reason?: string | null;
  status_details?: {
    reason?: string | null;
    description?: string | null;
    source?: string | null;
  } | null;
  created_at?: number;
}

export interface PayoutFailureClassification {
  /** True ONLY when the failure proves no payout was created at RazorpayX. */
  definiteNotCreated: boolean;
  /** True when money may have moved and a probe by id is mandatory. */
  uncertain: boolean;
  reason: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const RAZORPAYX_HOSTNAME = "api.razorpay.com";

export function defaultRazorpayXTransport(req: RazorpayXRequest): Promise<RazorpayXResponse> {
  const options: https.RequestOptions = {
    hostname: RAZORPAYX_HOSTNAME,
    path: req.path,
    method: req.method,
    headers: req.headers,
  };
  return new Promise((resolve, reject) => {
    const httpReq = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on("end", () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          bodyText: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    httpReq.on("error", (err) => reject(err));
    httpReq.setTimeout(DEFAULT_TIMEOUT_MS, () =>
      httpReq.destroy(new Error("RazorpayX request timed out"))
    );
    if (req.body !== undefined) {
      httpReq.write(req.body);
    }
    httpReq.end();
  });
}

/**
 * Did this RazorpayX payout failure PROVE that no money moved?
 *
 * Mirrors `classifyRefundFailure` in `modules/payments/razorpay.service.ts`:
 *  - HTTP 409 is an unresolved idempotency/in-flight conflict -> UNCERTAIN.
 *  - HTTP 429 tells us NOTHING about whether the payout was created (the
 *    gateway may have accepted it and throttled the response) -> UNCERTAIN.
 *    Treating it as definite let a retry mint a new idempotency key and pay
 *    the same settlement twice.
 *  - Any other HTTP 4xx -> DEFINITE rejection (`definiteNotCreated: true`).
 *  - Pre-request transport errors (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`,
 *    `EHOSTUNREACH`, `ENETUNREACH`) -> DEFINITE (`definiteNotCreated: true`).
 *  - Everything else (5xx, timeout, socket hangup after bytes left, mangled
 *    2xx body, unknown error) -> UNCERTAIN (`definiteNotCreated: false`).
 */
export function classifyPayoutFailure(err: any): PayoutFailureClassification {
  const status = Number(err?.statusCode ?? err?.status ?? err?.response?.status);
  if (Number.isFinite(status) && status === 429) {
    return {
      definiteNotCreated: false,
      uncertain: true,
      reason: "gateway_throttled_429",
    };
  }
  // 408 proves only that the response was not received in time; it does NOT
  // prove the payout was never created. A retry with a new key could pay twice.
  if (Number.isFinite(status) && (status === 408 || status === 409)) {
    return {
      definiteNotCreated: false,
      uncertain: true,
      reason: `gateway_timeout_or_conflict_${status}`,
    };
  }
  if (Number.isFinite(status) && status >= 400 && status < 500) {
    return {
      definiteNotCreated: true,
      uncertain: false,
      reason: `gateway_rejected_${status}`,
    };
  }
  const code = String(err?.code || "");
  if (
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH"
  ) {
    return {
      definiteNotCreated: true,
      uncertain: false,
      reason: `request_never_sent_${code}`,
    };
  }
  return {
    definiteNotCreated: false,
    uncertain: true,
    reason: "uncertain_outcome",
  };
}

export interface RazorpayXPayoutClient {
  createContact(payload: RazorpayXContactPayload): Promise<RazorpayXContactResponse>;
  createFundAccount(payload: RazorpayXFundAccountPayload): Promise<RazorpayXFundAccountResponse>;
  createPayout(
    payload: RazorpayXPayoutPayload,
    idempotencyKey: string
  ): Promise<RazorpayXPayoutEntity>;
  fetchPayoutById(payoutId: string): Promise<RazorpayXPayoutEntity>;
  fetchPayoutsByReferenceId(
    accountNumber: string,
    referenceId: string
  ): Promise<RazorpayXPayoutEntity[]>;
}

export function createRazorpayXPayoutClient(
  options: {
    transport?: RazorpayXTransport;
    keyId?: string;
    keySecret?: string;
  } = {}
): RazorpayXPayoutClient {
  const transport = options.transport ?? defaultRazorpayXTransport;

  async function requestJson<T>(
    method: "GET" | "POST",
    path: string,
    payload?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    assertPayoutsConfigured();
    const keyId = options.keyId ?? config.razorpayX.keyId;
    const keySecret = options.keySecret ?? config.razorpayX.keySecret;
    const body = payload !== undefined ? JSON.stringify(payload) : undefined;
    const headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
      ...(body !== undefined
        ? {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
          }
        : {}),
      ...(extraHeaders || {}),
    };

    const res = await transport({ method, path, headers, body });
    const status = res.statusCode ?? 0;
    const text = res.bodyText || "";
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Non-JSON gateway response — treated as uncertain if status was 2xx or 5xx.
    }

    if (status >= 200 && status < 300) {
      if (!parsed || typeof parsed !== "object") {
        const malformedErr: any = new Error(
          `RazorpayX returned HTTP ${status} with an unparseable JSON body`
        );
        malformedErr.statusCode = status;
        malformedErr.gatewayStatus = status;
        malformedErr.providerOrigin = "razorpayx";
        throw malformedErr;
      }
      return parsed as T;
    }

    const desc =
      (parsed && parsed.error && parsed.error.description) ||
      (parsed && parsed.message) ||
      text ||
      `HTTP ${status}`;
    const httpErr: any = new Error(String(desc).slice(0, 500));
    httpErr.statusCode = status;
    httpErr.gatewayStatus = status;
    httpErr.providerOrigin = "razorpayx";
    if (parsed?.error?.code) {
      httpErr.gatewayErrorCode = String(parsed.error.code);
    }
    throw httpErr;
  }

  return {
    async createContact(payload) {
      const result = await requestJson<RazorpayXContactResponse>(
        "POST",
        "/v1/contacts",
        payload
      );
      if (!result?.id || typeof result.id !== "string") {
        const err: any = new Error("RazorpayX contact response missing id");
        err.providerOrigin = "razorpayx";
        throw err;
      }
      return result;
    },

    async createFundAccount(payload) {
      const result = await requestJson<RazorpayXFundAccountResponse>(
        "POST",
        "/v1/fund_accounts",
        payload
      );
      if (!result?.id || typeof result.id !== "string") {
        const err: any = new Error("RazorpayX fund_account response missing id");
        err.providerOrigin = "razorpayx";
        throw err;
      }
      return result;
    },

    async createPayout(payload, idempotencyKey) {
      if (!idempotencyKey || !idempotencyKey.trim()) {
        throw new Error("createPayout requires a non-empty idempotencyKey");
      }
      const result = await requestJson<RazorpayXPayoutEntity>(
        "POST",
        "/v1/payouts",
        payload,
        { "X-Payout-Idempotency": idempotencyKey }
      );
      if (!result?.id || typeof result.id !== "string") {
        // 2xx without a payout id is an UNCERTAIN outcome (no 4xx status).
        const err: any = new Error("RazorpayX payout response missing id");
        err.providerOrigin = "razorpayx";
        throw err;
      }
      return result;
    },

    async fetchPayoutById(payoutId) {
      const trimmed = String(payoutId || "").trim();
      if (!trimmed) {
        throw new Error("fetchPayoutById requires a non-empty payoutId");
      }
      return await requestJson<RazorpayXPayoutEntity>(
        "GET",
        `/v1/payouts/${encodeURIComponent(trimmed)}`
      );
    },

    async fetchPayoutsByReferenceId(accountNumber, referenceId) {
      const acct = String(accountNumber || "").trim();
      const refId = String(referenceId || "").trim();
      if (!acct || !refId) {
        throw new Error("fetchPayoutsByReferenceId requires accountNumber and referenceId");
      }
      const query = new URLSearchParams({
        account_number: acct,
        reference_id: refId,
      }).toString();
      const result = await requestJson<{ items?: RazorpayXPayoutEntity[] }>(
        "GET",
        `/v1/payouts?${query}`
      );
      // A malformed/reshaped 2xx body is NOT proof that no payout exists. The
      // probe uses this call to decide whether an uncertain payout was created;
      // silently returning [] would let a retry mint a new key and pay twice.
      if (!Array.isArray(result?.items)) {
        throw new Error(
          "fetchPayoutsByReferenceId: gateway response is missing the items array — outcome unknown"
        );
      }
      return result.items;
    },
  };
}
