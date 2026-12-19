/**
 * URL safety gates (merged from core + partner).
 *
 * Customer-facing tracking links originate from order docs, and staff can
 * store arbitrary riderTrackingUrl values via manual rider assignment. An
 * unguarded href turns any compromised/mistyped entry into a phishing link
 * behind a trusted tracking label. Only the courier hosts our live adapters
 * actually return may render as links, and only over https.
 *
 * Staff/operator-supplied links (campaign deep links, promo images, courier
 * tracking URLs) render in apps and push payloads. Unchecked they become
 * javascript:/data: navigation or phishing. Every check is allowlist-based —
 * unknown schemes/hosts are rejected, never sanitized.
 */

// Marketing deep links: app scheme or owned https hosts only.
const APP_DEEP_LINK = /^burgonomics:\/\/(menu|offers|stores|orders|profile)([/?#][\w\-/?=&%#]*)?$/;
const WEB_DEEP_LINK =
  /^https:\/\/(burgonomics\.com|partner\.burgonomics\.com|burgonomics\.netlify\.app)(\/[\w\-/?=&%#]*)?$/;

/** Marketing deep links: app scheme or owned https hosts only. */
export function isSafeDeepLink(url: string): boolean {
  const v = url.trim();
  return APP_DEEP_LINK.test(v) || WEB_DEEP_LINK.test(v);
}

/** Promo/campaign images: https only (no data:/javascript:/file:). */
export function isSafeImageUrl(url: string): boolean {
  const v = url.trim();
  return /^https:\/\/[^\s"'<>]+$/.test(v);
}

/**
 * Courier hosts whose tracking pages may be linked, mirroring the two apps:
 * - Borzo: `borzo.adapter.ts` reads `tracking_url` (links live on borzo.in /
 *   borzodelivery.com);
 * - Shadowfax: `shadowfax.adapter.ts` reads `track_url`/`tracking_url`
 *   (shadowfax.in);
 * - Porter: legacy bookings already stored in Firestore (porter.in).
 */
const TRACKING_HOSTS: readonly string[] = [
  "porter.in",
  "borzo.in",
  "borzodelivery.com",
  "shadowfax.in",
];

/** Exact host or a subdomain of it — never a look-alike like notporter.in. */
function hostMatches(host: string, allowedHost: string): boolean {
  return host === allowedHost || host.endsWith(`.${allowedHost}`);
}

/**
 * Courier tracking links: https on an allowlisted courier host only.
 * `porterBaseHost` is the legacy override for deployments that front Porter on
 * another host; it gets the same exact-or-subdomain match.
 */
export function isSafeTrackingUrl(url: string, porterBaseHost?: string): boolean {
  const v = url.trim();
  if (!/^https:\/\/[^\s"'<>]+$/.test(v)) return false;
  try {
    const parsed = new URL(v);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (TRACKING_HOSTS.some((allowed) => hostMatches(host, allowed))) return true;
    if (porterBaseHost && hostMatches(host, porterBaseHost.toLowerCase())) return true;
    return false;
  } catch {
    return false;
  }
}

/** tel: links: digits/spaces/dashes only, sane length. */
export function isSafeTelNumber(phone: string): boolean {
  return /^[+0-9][0-9\s-]{6,15}$/.test((phone || "").trim());
}

/** mailto: links: basic shape + never fixture domains. */
export function isSafeEmail(email: string): boolean {
  const v = (email || "").trim().toLowerCase();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v)) return false;
  const host = v.split("@")[1];
  return !host.endsWith(".example") && host !== "example.com";
}
