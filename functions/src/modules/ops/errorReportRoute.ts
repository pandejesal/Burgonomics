import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { respondRouteError } from "../../core/httpErrors";
import { isJsonBodyMediaType, mediaTypeOf } from "../../core/jsonMediaType";

/**
 * Unauthenticated, redacted browser-error beacon endpoint (`POST /api/error-report`).
 *
 * Matches the customer app's `browserErrorSink.ts` payload:
 *   `{ type: "browser_error", code, route, ts }`
 *
 * Security & privacy contract:
 * - Bounded body: 2 KiB max (checked via Content-Length before buffering AND
 *   enforced by `express.raw({ limit })` on the actual stream bytes).
 * - Accepts `application/json` (via `isJsonBodyMediaType`) and `text/plain`
 *   (what `navigator.sendBeacon(url, jsonString)` sends by browser spec);
 *   rejects every other Content-Type with `415 UNSUPPORTED_MEDIA_TYPE`.
 * - Strict schema: rejects extra fields (`message`, `stack`, `email`, `phone`,
 *   etc.), arbitrary free text, query strings/hashes, control characters, and
 *   non-ISO timestamps without echoing rejected values.
 * - Defense-in-depth route re-templating: mirrors `routeTemplate.ts` so any
 *   identifier-like segment that slips past the client becomes `:id`.
 * - Log-only sink (zero Firestore writes, zero alert fan-out): avoids
 *   unauthenticated write-amplification while emitting a single-line bounded
 *   JSON record for Cloud Logging with fixed keys only (no IP, headers, uid,
 *   cookies, User-Agent, or raw body).
 */
export const ERROR_REPORT_PATH = "/api/error-report";
export const ERROR_REPORT_MAX_BODY_BYTES = 2048;
export const ERROR_REPORT_RATE_LIMIT_MAX = 20;

const ERROR_CODE_MAX_LEN = 64;
const ERROR_ROUTE_MAX_LEN = 200;
const ERROR_TS_MAX_LEN = 40;

const HTTP_CODE_RE = /^HTTP [1-5]\d{2}$/;
const FIREBASE_SDK_CODE_RE =
  /^(?:auth|firestore|storage|functions|appCheck|app-check|messaging|installations|analytics|remote-config)\/[a-z][a-z0-9-]{0,47}$/;
const GENERIC_CODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const DISALLOWED_ID_CODE_PREFIX_RE = /^(?:ord|pay|cust)_/i;
const LONG_DIGIT_RUN_RE = /\d{6,}/;

const SAFE_ROUTE_RE = /^\/[A-Za-z0-9_/:.-]*$/;
const DOT_DOT_SEGMENT_RE = /(?:^|\/)\.\.(?:\/|$)/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONGO_ID_SEGMENT_RE = /^[0-9a-f]{24}$/i;
const PREFIXED_ID_SEGMENT_RE =
  /^(?:ord_|pay_|cust_|u\d|ticket[-_]|order[-_]|user[-_]|users[-_]|address[-_]|store[-_]|branch[-_])/i;
const OPAQUE_ID_SEGMENT_RE = /^[A-Za-z0-9]{16,}$/;

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isSafeErrorCode(value: string): boolean {
  if (value.length === 0 || value.length > ERROR_CODE_MAX_LEN) return false;
  if (HTTP_CODE_RE.test(value)) return true;
  if (LONG_DIGIT_RUN_RE.test(value)) return false;
  if (FIREBASE_SDK_CODE_RE.test(value)) return true;
  if (GENERIC_CODE_RE.test(value) && !DISALLOWED_ID_CODE_PREFIX_RE.test(value)) {
    return true;
  }
  return false;
}

/**
 * Defense-in-depth mirror of the customer app's `templateRoutePath`.
 * Callers are expected to send already-templated routes; this ensures a
 * buggy or crafted payload can never log identifier segments.
 */
export function templateServerRoutePath(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
  const segments = withoutQuery.split("/").filter((segment) => segment.length > 0);
  const templated = segments.map((segment) => {
    if (segment === ":id") return segment;
    if (
      segment.includes(":") ||
      /^\d+$/.test(segment) ||
      UUID_SEGMENT_RE.test(segment) ||
      MONGO_ID_SEGMENT_RE.test(segment) ||
      PREFIXED_ID_SEGMENT_RE.test(segment) ||
      OPAQUE_ID_SEGMENT_RE.test(segment) ||
      (segment.length >= 4 && /\d/.test(segment))
    ) {
      return ":id";
    }
    return segment;
  });
  const result = `/${templated.join("/")}`;
  return result.length <= ERROR_ROUTE_MAX_LEN ? result : "/";
}

export const errorReportSchema = z
  .object({
    type: z.literal("browser_error"),
    code: z.string().trim().refine(isSafeErrorCode, "invalid error code"),
    route: z
      .string()
      .min(1)
      .max(ERROR_ROUTE_MAX_LEN)
      .refine(
        (value) =>
          SAFE_ROUTE_RE.test(value) &&
          !value.includes("//") &&
          !DOT_DOT_SEGMENT_RE.test(value),
        "invalid route",
      )
      .transform(templateServerRoutePath),
    ts: z
      .string()
      .trim()
      .min(1)
      .max(ERROR_TS_MAX_LEN)
      .refine((value) => {
        if (!ISO_TS_RE.test(value)) return false;
        const parsed = Date.parse(value);
        return Number.isFinite(parsed);
      }, "invalid timestamp")
      .transform((value) => new Date(Date.parse(value)).toISOString()),
  })
  .strict();

export type ValidatedErrorReport = z.infer<typeof errorReportSchema>;

function isPlainTextMediaType(req: Request): boolean {
  const raw = req.headers["content-type"];
  const value = Array.isArray(raw) ? raw.join(", ") : raw;
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.includes(",")) return false;
  return mediaTypeOf(value) === "text/plain";
}

function isAcceptedErrorReportContentType(req: Request): boolean {
  return isJsonBodyMediaType(req) || isPlainTextMediaType(req);
}

function checkContentTypeAndLength(req: Request, res: Response, next: NextFunction): void {
  if (!isAcceptedErrorReportContentType(req)) {
    res.status(415).json({
      error: "Unsupported Media Type: Content-Type must be application/json or text/plain.",
      code: "UNSUPPORTED_MEDIA_TYPE",
    });
    return;
  }

  const rawLength = req.headers["content-length"];
  if (rawLength !== undefined) {
    const lengthHeader = Array.isArray(rawLength) ? rawLength[0] : rawLength;
    if (typeof lengthHeader !== "string" || !/^\d+$/.test(lengthHeader.trim())) {
      res.status(400).json({
        error: "Invalid Content-Length header",
        code: "INVALID_CONTENT_LENGTH",
      });
      return;
    }
    if (Number(lengthHeader.trim()) > ERROR_REPORT_MAX_BODY_BYTES) {
      res.status(413).json({
        error: "Request body too large",
        code: "PAYLOAD_TOO_LARGE",
      });
      return;
    }
  }

  next();
}

const errorReportRawParser = express.raw({
  type: () => true,
  limit: ERROR_REPORT_MAX_BODY_BYTES,
});

function errorReportBodyErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!err) {
    next();
    return;
  }
  const type = String((err as { type?: unknown })?.type ?? "");
  if (type === "entity.too.large") {
    res.status(413).json({ error: "Request body too large", code: "PAYLOAD_TOO_LARGE" });
    return;
  }
  res.status(400).json({ error: "Malformed JSON body", code: "INVALID_JSON" });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function handleErrorReport(req: Request, res: Response): void {
  try {
    const rawBody = (req as Request & { rawBody?: unknown }).rawBody;
    const body = req.body;
    // Cloud Functions v2 (functions-framework) pre-parses `text/plain` beacon
    // bodies into a string `req.body` and sets `req._body = true` + `req.rawBody`
    // before Express runs, so `express.raw` skips them. Parse from Buffer or
    // string while always enforcing ERROR_REPORT_MAX_BODY_BYTES.
    const rawBuffer = Buffer.isBuffer(body)
      ? body
      : Buffer.isBuffer(rawBody)
        ? rawBody
        : null;
    let candidate: unknown;
    if (rawBuffer !== null || typeof body === "string") {
      const byteLength =
        rawBuffer !== null ? rawBuffer.byteLength : Buffer.byteLength(body, "utf8");
      if (byteLength > ERROR_REPORT_MAX_BODY_BYTES) {
        res.status(413).json({ error: "Request body too large", code: "PAYLOAD_TOO_LARGE" });
        return;
      }
      if (byteLength === 0) {
        res.status(400).json({ error: "Malformed JSON body", code: "INVALID_JSON" });
        return;
      }
      try {
        candidate = JSON.parse(
          rawBuffer !== null ? rawBuffer.toString("utf8") : body,
        );
      } catch {
        res.status(400).json({ error: "Malformed JSON body", code: "INVALID_JSON" });
        return;
      }
    } else {
      candidate = body;
    }

    if (!isPlainObject(candidate)) {
      res.status(400).json({
        error: "Invalid error report payload",
        code: "INVALID_ERROR_REPORT",
      });
      return;
    }

    const parsed = errorReportSchema.safeParse(candidate);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid error report payload",
        code: "INVALID_ERROR_REPORT",
      });
      return;
    }

    const { type, code, route, ts } = parsed.data;
    // Emit exactly six fixed, validated keys as single-line JSON for Cloud Logging.
    // Never log headers, IP, User-Agent, cookies, uid, raw body, or rejected input.
    console.warn(
      JSON.stringify({
        event: "client.browser_error",
        type,
        code,
        route,
        ts,
        receivedAt: new Date().toISOString(),
      }),
    );

    res.status(202).json({ ok: true });
  } catch (err: unknown) {
    respondRouteError(res, err, 500, {
      scope: "api/error-report",
      message: "Failed to record error report",
      code: "ERROR_REPORT_FAILED",
    });
  }
}

export function registerErrorReportRoute(app: Express): void {
  app.post(
    ERROR_REPORT_PATH,
    checkContentTypeAndLength,
    errorReportRawParser,
    errorReportBodyErrorHandler,
    handleErrorReport,
  );
}
