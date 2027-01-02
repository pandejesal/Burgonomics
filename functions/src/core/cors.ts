/**
 * CORS origin policy for the Cloud Functions API.
 *
 * Kept out of index.ts (which boots the Express app at import) so the origin
 * decision is unit-testable. Every entry is an EXACT origin — no wildcard, no
 * regex, no plain-http dev origin in production.
 */
import { isDeclaredProduction } from "../config/env";

/** Native shells (Capacitor) and the deployed web origins the apps use. */
export const APP_ALLOWED_ORIGINS: readonly string[] = [
  "https://burgonomics.com",
  // Legacy marketing/www web origins kept so existing browser sessions on those
  // hosts can still reach the API. Native App Links / Universal Links now
  // declare only https://burgonomics.web.app (see AndroidManifest.xml and
  // App.entitlements); www is no longer a declared association host.
  "https://www.burgonomics.com",
  "https://partner.burgonomics.com",
  // Netlify hosting is retired (ledger P-85): never trust the old static host.
  "capacitor://localhost",
  // Capacitor Android serves the bundled web app from https://localhost.
  "https://localhost",
  "https://burgonomics-7faa8.web.app",
  "https://burgonomics-7faa8.firebaseapp.com",
  "https://burgonomics-partner.web.app",
  "https://burgonomics-partner.firebaseapp.com",
  // Production Firebase Hosting sites (burgonomics-prod).
  "https://burgonomics.web.app",
  "https://burgonomics.firebaseapp.com",
  "https://burgonomics-partner-prod.web.app",
  "https://burgonomics-partner-prod.firebaseapp.com",
];

/**
 * Plain-http dev origins must never be credentialed in production: auth is
 * Bearer-based (no cookies to steal), but there is no reason to widen the
 * surface. Preview deploys use an exact host, not a wildcard.
 */
export function devAllowedOrigins(nodeEnv: string | undefined): string[] {
  return nodeEnv === "production"
    ? []
    : ["http://localhost:8080", "http://localhost:5173", "http://localhost:3000"];
}

/**
 * Exact HTTPS origins an operator explicitly trusts for a temporary window
 * (e.g. a Firebase Hosting preview channel) via `APP_EXTRA_ALLOWED_ORIGINS`
 * (comma-separated). Every entry must be a bare https origin — no scheme
 * other than https, no wildcard, path, query, fragment, port above 65535 or
 * userinfo — so a typo can never widen the policy to a suffix match.
 */
const EXTRA_ORIGIN_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{2,5})?$/i;

export function extraAllowedOrigins(
  raw: string | undefined = process.env.APP_EXTRA_ALLOWED_ORIGINS
): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry || entry.length > 255 || !EXTRA_ORIGIN_RE.test(entry)) return false;
      if (entry.includes("*")) return false;
      const portMatch = /:(\d+)$/.exec(entry);
      if (portMatch) {
        const port = Number(portMatch[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
      }
      return true;
    });
}

/** A missing Origin is a non-browser agent (mobile client, server call). */
export function isCorsOriginAllowed(
  origin: string | undefined,
  nodeEnv: string | undefined = isDeclaredProduction() ? "production" : "development"
): boolean {
  if (!origin) return true;
  if (APP_ALLOWED_ORIGINS.includes(origin)) return true;
  if (extraAllowedOrigins().includes(origin)) return true;
  return devAllowedOrigins(nodeEnv).includes(origin);
}

/**
 * The Error handed to the `cors` callback for a rejected origin. `status` and
 * `statusCode` both carry 403 so Express answers 403, not the 500 a nameless
 * rejection used to produce.
 */
export function corsOriginError(
  origin: string | undefined,
  nodeEnv: string | undefined = isDeclaredProduction() ? "production" : "development"
): (Error & { status: number; statusCode: number }) | null {
  if (isCorsOriginAllowed(origin, nodeEnv)) return null;
  const err = new Error("CORS origin not allowed by Burgonomics security policy") as Error & {
    status: number;
    statusCode: number;
  };
  err.status = 403;
  err.statusCode = 403;
  return err;
}
