#!/usr/bin/env node
/**
 * Post-deploy verification for the LIVE Firebase Hosting sites.
 *
 * Why this exists (round-7 findings W5-R2-F1 / W5-R2-F3 / W5-R7-F1): a green
 * `firebase deploy --only hosting` proves the upload succeeded, not that the
 * live sites serve the fixed bundle. The live customer site was observed
 * serving a stale build: GST-inclusive Terms, the uncreated
 * privacy@/nodal@ mailboxes, a "Data Protection Officer" line, an FSSAI
 * placeholder, a weaker CSP and an empty apple-app-site-association. Reviewers
 * read the live site, so every one of those facts has to be asserted AFTER the
 * deploy or the lane can report success while shipping copy that was fixed
 * months ago.
 *
 * The auditor is pure: `auditLiveHosting(snapshot)` takes already-fetched
 * pages and returns problems. `collectSnapshot()` is the only network code, so
 * the unit tests never touch the internet.
 *
 * Usage:
 *   node scripts/verify-live-hosting.mjs
 *
 *   CUSTOMER_SITE_BASE   override the customer site base (default
 *                        https://burgonomics.web.app)
 *   PARTNER_SITE_BASE    override the partner site base (default
 *                        https://burgonomics-partner-prod.web.app)
 *
 * Exit codes: 0 every live check passed, 1 a live fact is stale/missing.
 */
export const DEFAULT_CUSTOMER_BASE = "https://burgonomics.web.app";
export const DEFAULT_PARTNER_BASE = "https://burgonomics-partner-prod.web.app";

/**
 * The Firebase project a production bundle must name, and the staging twin it
 * must never name. Hosting can be pointed at the right site while serving a
 * bundle built against the other project (the 2026-12 live customer site did
 * exactly that: burgonomics.web.app served a burgonomics-7faa8 build), so the
 * project id inside the shipped JavaScript is asserted, not just the host.
 */
export const PRODUCTION_PROJECT_ID = "burgonomics-prod";
export const STAGING_PROJECT_ID = "burgonomics-7faa8";

/** Bound on the followed bundle graph; a runaway reference list is reported. */
export const MAX_BUNDLE_ASSETS = 25;

/** Routes Apple/Google reviewers and customers actually open. */
export const CUSTOMER_ROUTES = [
  "/",
  "/legal/",
  "/legal/terms",
  "/legal/privacy",
  "/legal/grievance",
  "/legal/refund-policy",
  "/legal/delete-account",
];
/**
 * Store-facing Partner routes. /privacy and /support are the Privacy Policy and
 * Support URLs the store docs name, so they must be fetched and checked too -
 * a 404 there breaks the store listing just as a 404 on /terms would.
 */
export const PARTNER_ROUTES = ["/", "/terms", "/privacy", "/support"];

/** Customer routes that must be the static legal HTML, never the SPA catch-all. */
export const STATIC_LEGAL_ROUTES = CUSTOMER_ROUTES.filter((path) => path.startsWith("/legal"));

/** The Firebase Hosting SPA fallback (app shell), which answers every unknown path with 200. */
const APP_SHELL_MOUNT = /<div\s+id=["']app["']\s*>\s*<\/div>/i;
const APP_SHELL_SCRIPT = /<script\b[^>]*\btype=["']module["']/i;
const APP_SHELL_TITLE = /<title>\s*BURGONOMICS\s*[—–-]\s*The House of DAMN GOOD BURGERS/i;

/**
 * True when a body is the app shell rather than a rendered static page. The
 * SPA catch-all returns HTTP 200 for every legal path, so a status-only audit
 * accepted an empty shell (W24-R7-F02).
 */
export function looksLikeAppShell(html) {
  const body = String(html ?? "");
  return APP_SHELL_MOUNT.test(body) || APP_SHELL_SCRIPT.test(body) || APP_SHELL_TITLE.test(body);
}

/**
 * The JavaScript the HTML loads eagerly: module scripts and modulepreload
 * links. Classic scripts (theme-boot.js), stylesheets, icons and source maps
 * are not the app bundle, so they are not followed.
 */
export function eagerScriptAssets(html) {
  const assets = new Set();
  for (const match of String(html ?? "").matchAll(/<(script|link)\b[^>]*>/gi)) {
    const tag = match[0];
    const isScript = /^<script/i.test(tag);
    const wanted = isScript
      ? /\btype=["']module["']/i.test(tag)
      : /\brel=["']modulepreload["']/i.test(tag);
    if (!wanted) continue;
    const source = /\b(?:src|href)=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!source) continue;
    if (!/\.m?js(?:[?#].*)?$/i.test(source)) continue;
    assets.add(source);
  }
  return [...assets];
}

/**
 * The env/firebase/main chunks a bundle eagerly imports. Those chunks carry the
 * Firebase project id, and following only them keeps the check to a handful of
 * requests instead of the whole lazy-route graph.
 */
export function projectAssetReferences(body) {
  const found = new Set();
  const pattern = /(["'`(/\s])(?:\.\/)?(assets\/(?:env|firebase|main)[-.][A-Za-z0-9_-]+\.m?js)/g;
  for (const match of String(body ?? "").matchAll(pattern)) found.add(`/${match[2]}`);
  return [...found];
}

/** A source map URL is metadata, not shipped code; never scan it as a bundle. */
function stripSourceMapComments(body) {
  return String(body ?? "")
    .replace(/\/\/#\s*sourceMappingURL=\S+/g, "")
    .replace(/\/\*#\s*sourceMappingURL=[^*]+\*\//g, "");
}

function projectIdPattern(projectId) {
  return new RegExp(`(?<![A-Za-z0-9_-])${projectId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_-])`);
}

/**
 * Problems for one site's shipped JavaScript: the production Firebase project
 * must be named somewhere and the staging twin must never be. Non-JavaScript
 * entries (a source map, or HTML served by the SPA rewrite for a missing
 * hashed asset) are reported or skipped, never scanned as a bundle.
 */
export function auditBundleProject(
  site,
  problems,
  { productionProjectId = PRODUCTION_PROJECT_ID, stagingProjectId = STAGING_PROJECT_ID } = {},
) {
  const bundle = site.bundle;
  if (!bundle) {
    problems.push(`${site.baseUrl}: JavaScript bundle not fetched`);
    return;
  }
  if (bundle.truncated) {
    problems.push(
      `${site.baseUrl}: bundle references more than ${MAX_BUNDLE_ASSETS} assets; refusing to audit a truncated graph`,
    );
  }
  const entries = Object.entries(bundle.assets ?? {});
  if (entries.length === 0) {
    problems.push(`${site.baseUrl}: no JavaScript bundle assets were fetched`);
    return;
  }
  const production = projectIdPattern(productionProjectId);
  const staging = projectIdPattern(stagingProjectId);
  let sawProduction = false;
  for (const [assetPath, asset] of entries) {
    if (!asset || asset.error) {
      problems.push(`${site.baseUrl}${assetPath}: unreachable (${asset?.error ?? "unknown error"})`);
      continue;
    }
    if (asset.status !== 200) {
      problems.push(`${site.baseUrl}${assetPath}: HTTP ${asset.status}, expected 200`);
      continue;
    }
    const body = String(asset.body ?? "");
    const contentType = headerValue(asset.headers, "content-type") ?? "";
    // A missing hashed asset falls through the hosting SPA rewrite and answers
    // 200 with index.html. Scanning that HTML for project ids would be a false
    // pass/fail; report it as the wrong content instead.
    if (/text\/html/i.test(contentType) || looksLikeAppShell(body)) {
      problems.push(`${site.baseUrl}${assetPath}: served HTML/the SPA shell, not the JavaScript asset`);
      continue;
    }
    const isJsAssetPath = /\.m?js$/i.test(assetPath);
    const isJsContentType = isJavaScriptContentType(contentType);
    if (!isJsContentType && !isJsAssetPath) continue;
    // A .js URL answered with application/json or text/plain is not the
    // shipped bundle; scanning JSON as code could let non-JS content satisfy
    // (or fail) the project-id audit. Report the wrong content type instead.
    if (!isJsContentType) {
      problems.push(
        `${site.baseUrl}${assetPath}: content-type is ${contentType || "(missing)"}, expected JavaScript`,
      );
      continue;
    }
    const source = stripSourceMapComments(body);
    if (staging.test(source)) {
      problems.push(
        `${site.baseUrl}${assetPath}: bundle references the staging Firebase project ${stagingProjectId}`,
      );
    }
    if (production.test(source)) sawProduction = true;
  }
  if (!sawProduction) {
    problems.push(
      `${site.baseUrl}: no bundle asset names the production Firebase project ${productionProjectId}`,
    );
  }
}

/** Required copy on the Play account-deletion page (static HTML, not the shell). */
export const DELETE_ACCOUNT_MARKERS = [
  { pattern: /Delete your account/i, label: '"Delete your account"' },
  { pattern: /Option 1\b/i, label: '"Option 1" (in-app deletion)' },
  { pattern: /(?:tech|support)@burgonomics\.com/i, label: "the support@burgonomics.com or tech@burgonomics.com contact" },
];

const AASA = "/.well-known/apple-app-site-association";
const ASSETLINKS = "/.well-known/assetlinks.json";

/**
 * W25-R4-F03: the Universal Link paths the shipped generator writes
 * (`scripts/generate-aasa.mjs` in both app repos), keyed by app-id suffix. A
 * correct appID with `paths: ["*"]` would make the app claim every URL, and a
 * missing path silently breaks that flow - both must fail the audit.
 */
export const AASA_EXPECTED_PATHS = {
  ".com.burgonomics": ["/orders/*", "/menu/*", "/profile/*"],
  ".com.burgonomics.partner": ["/orders/*", "/tickets/*"],
};

/** Every app id on an AASA detail (legacy `appID` or current `appIDs`). */
function detailAppIds(detail) {
  const ids = [];
  if (Array.isArray(detail?.appIDs)) ids.push(...detail.appIDs);
  if (typeof detail?.appID === "string") ids.push(detail.appID);
  return ids;
}

/**
 * Package names of the apps that intentionally share the Firebase Hosting
 * origins, mirroring SHARED_HOST_APP_BUNDLE_IDS in
 * scripts/validate-mobile-hosting.cjs. An assetlinks statement for any other
 * package is stray and fails closed.
 */
export const SHARED_HOST_APP_PACKAGE_NAMES = ["com.burgonomics", "com.burgonomics.partner"];

/**
 * Canonical uppercase hex for a 32-byte SHA-256 certificate fingerprint.
 * Android accepts the colon-separated byte form and a plain 64-hex string;
 * anything else is not a fingerprint Google can match, so it returns undefined.
 */
export function normalizeSha256Fingerprint(value) {
  const normalized = String(value ?? "").replace(/:/g, "").toUpperCase();
  return /^[0-9A-F]{64}$/.test(normalized) ? normalized : undefined;
}

/** Every path on an AASA detail (`paths` or the component form). */
function detailPaths(detail) {
  const paths = [];
  if (Array.isArray(detail?.paths)) paths.push(...detail.paths.map(String));
  if (Array.isArray(detail?.components)) {
    for (const component of detail.components) {
      if (component && typeof component["/"] === "string") paths.push(component["/"]);
    }
  }
  return paths;
}

/**
 * Inclusive-GST wording. The owner's 2026-12-16 decision made GST exclusive
 * (menu prices are pre-GST; 5% = CGST 2.5% + SGST 2.5% is added at checkout on
 * food and packaging, never on delivery), so any of these on a live page is a
 * stale bundle. "exclude GST" does NOT match: `include` is not a substring of
 * `exclude`.
 */
export const INCLUSIVE_GST =
  /include[sd]?\s+(?:of\s+)?(?:5%\s*|five\s*percent\s*)?GST|GST[\s-]?inclusive|inclusive\s+of\s+(?:5%\s*)?GST|incl\.?\s*5%\s*GST|prices?\s+include\b[^.\n]{0,20}\bGST/i;

/** Facts that must not be live anywhere on the customer legal surfaces. */
export const STALE_LEGAL_FACTS = [
  { pattern: /\[\s*TO BE SUPPLIED/i, label: "a [TO BE SUPPLIED: …] placeholder" },
  { pattern: /1072X{6,}/i, label: "the masked FSSAI placeholder 1072XXXXXXXXXX" },
  { pattern: /privacy@burgonomics\.com/i, label: "the uncreated privacy@burgonomics.com mailbox" },
  { pattern: /nodal@burgonomics\.com/i, label: "the uncreated nodal@burgonomics.com mailbox" },
  { pattern: /Data Protection Officer/i, label: "a Data Protection Officer line" },
];

function headerValue(headers, name) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

/** Legitimate JavaScript response media types (optional charset parameter). */
function isJavaScriptContentType(value) {
  return /^(?:application|text)\/(?:x-)?(?:javascript|ecmascript)\s*(?:;|$)/i.test(
    String(value ?? "").trim(),
  );
}

/**
 * Directive -> token list, e.g. script-src -> ["'self'", "https://…"].
 *
 * W25-R4-F01: the FIRST occurrence wins. A browser ignores every later
 * occurrence of a directive, so the previous Map.set (last wins) audited a
 * policy the browser never enforces: `script-src 'self'; script-src
 * 'unsafe-inline'` is actually governed by the strict first value, and the
 * reverse order is actually weak.
 */
export function cspDirectives(csp) {
  const directives = new Map();
  for (const part of String(csp ?? "").split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    if (!directives.has(name)) directives.set(name, tokens.slice(1));
  }
  return directives;
}

/**
 * Directive names that occur more than once. Browsers ignore every occurrence
 * after the first, so a duplicate is ambiguous for a human reader and a defect
 * for the lane even when the first policy is the strict one.
 */
export function duplicateCspDirectives(csp) {
  const seen = new Set();
  const duplicates = [];
  for (const part of String(csp ?? "").split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    if (seen.has(name)) duplicates.push(name);
    else seen.add(name);
  }
  return duplicates;
}

function parseJson(body) {
  try {
    return { value: JSON.parse(body) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function canonicalHref(html) {
  const tag = /<link\b[^>]*rel=["']canonical["'][^>]*>/i.exec(html);
  if (!tag) return undefined;
  const href = /href=["']([^"']+)["']/i.exec(tag[0]);
  return href ? href[1] : undefined;
}

function ogUrl(html) {
  const tag = /<meta\b[^>]*property=["']og:url["'][^>]*>/i.exec(html);
  if (!tag) return undefined;
  const content = /content=["']([^"']+)["']/i.exec(tag[0]);
  return content ? content[1] : undefined;
}

function normaliseBase(baseUrl) {
  return String(baseUrl).replace(/\/+$/, "");
}

/**
 * W25-R4-F02: the canonical/og:url check used `startsWith(base)`, so
 * `https://burgonomics.web.app.evil.example/` passed - the real host is only a
 * string prefix of the lookalike. Parse both URLs and compare origins exactly,
 * keeping the base-path requirement. Unparseable values fail closed.
 */
export function urlSiteProblem(candidate, base) {
  let url;
  let baseUrl;
  try {
    url = new URL(candidate);
    baseUrl = new URL(base);
  } catch {
    return `is not a parseable URL: ${candidate}`;
  }
  if (url.origin !== baseUrl.origin) {
    return `points at ${candidate}, expected origin ${baseUrl.origin}`;
  }
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  if (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
    return `points at ${candidate}, outside the expected path ${basePath}`;
  }
  return undefined;
}

/**
 * W7-R7-F9: `burgonomics.com` is not attached to Firebase Hosting, so a
 * canonical/og:url pointing there is a specific, actionable defect. The generic
 * "expected <base>" branch used to run first (`!canonical.startsWith(base)` is
 * true for that case), so the specific diagnosis was unreachable. Check the
 * unattached domain first — but only when the audited site is NOT itself
 * burgonomics.com, otherwise a correct custom-domain canonical would be flagged.
 */
function isBurgonomicsComHost(baseUrl) {
  try {
    return /(^|\.)burgonomics\.com$/i.test(new URL(baseUrl).hostname);
  } catch {
    return /burgonomics\.com/i.test(String(baseUrl));
  }
}

/** Problems for one page that must be HTTP 200 and non-empty. */
function statusProblems(site, path) {
  const page = site.pages?.[path];
  if (!page) return [`${site.baseUrl}${path}: not fetched`];
  if (page.error) return [`${site.baseUrl}${path}: unreachable (${page.error})`];
  const problems = [];
  if (page.status !== 200) problems.push(`${site.baseUrl}${path}: HTTP ${page.status}, expected 200`);
  if (!page.body || page.body.trim().length === 0) problems.push(`${site.baseUrl}${path}: empty body`);
  return problems;
}

function auditCsp(site, path, problems) {
  const page = site.pages?.[path];
  if (!page || page.error) return;
  const csp = headerValue(page.headers, "content-security-policy");
  if (!csp) {
    problems.push(`${site.baseUrl}${path}: no Content-Security-Policy header`);
    return;
  }
  const directives = cspDirectives(csp);
  // Without either directive a page restricts nothing script-side; an absent
  // both is a missing gate, not a strict policy.
  if (!directives.has("script-src") && !directives.has("default-src")) {
    problems.push(`${site.baseUrl}${path}: CSP has neither script-src nor default-src`);
  }
  // W25-R4-F01: a repeated directive is reported regardless of which copy is
  // stronger - the browser only honours the first and the rest are dead text.
  for (const directive of duplicateCspDirectives(csp)) {
    problems.push(
      `${site.baseUrl}${path}: CSP repeats the ${directive} directive (browsers ignore every occurrence after the first)`,
    );
  }
  const scriptSrc = directives.get("script-src") ?? directives.get("default-src") ?? [];
  for (const token of ["'unsafe-inline'", "'unsafe-eval'"]) {
    if (scriptSrc.some((source) => source.toLowerCase() === token)) {
      problems.push(`${site.baseUrl}${path}: script-src still allows ${token}`);
    }
  }
  // A narrower script-src-elem / script-src-attr directive overrides the
  // generic script-src for elements/event-handler attributes; either one
  // admitting unsafe-inline/unsafe-eval is a weakened policy even when the
  // generic script-src stays strict. CSP keyword-sources are ASCII
  // case-insensitive in browsers, so compare lowercased tokens.
  for (const directiveName of ["script-src-elem", "script-src-attr"]) {
    const tokens = (directives.get(directiveName) ?? []).map((source) => source.toLowerCase());
    for (const token of ["'unsafe-inline'", "'unsafe-eval'"]) {
      if (tokens.includes(token)) {
        problems.push(`${site.baseUrl}${path}: ${directiveName} still allows ${token}`);
      }
    }
  }
  if (/['"]unsafe-eval['"]/i.test(csp)) {
    problems.push(`${site.baseUrl}${path}: CSP still allows 'unsafe-eval' anywhere`);
  }
  if (!directives.has("frame-ancestors")) {
    problems.push(`${site.baseUrl}${path}: CSP has no frame-ancestors directive`);
  }
  if (!directives.has("object-src")) {
    problems.push(`${site.baseUrl}${path}: CSP has no object-src directive`);
  }
}

function auditAssociation(site, path, { packageName, appIdSuffix }, problems) {
  const page = site.pages?.[path];
  if (!page) {
    problems.push(`${site.baseUrl}${path}: not fetched`);
    return;
  }
  if (page.error) {
    problems.push(`${site.baseUrl}${path}: unreachable (${page.error})`);
    return;
  }
  // W25-R4-F03: Apple and Google fetch the association files directly; a
  // redirect (even to the same content elsewhere) makes verification fail, and
  // the old audit threw the final URL away. fetchPage now records it.
  const expectedUrl = `${normaliseBase(site.baseUrl)}${path}`;
  const finalUrl = page.finalUrl ?? page.url;
  if (page.redirected || (finalUrl && normaliseBase(finalUrl) !== expectedUrl)) {
    problems.push(
      `${site.baseUrl}${path}: ${page.redirected ? "redirected" : "served from"} ${finalUrl ?? "(unknown URL)"}; ` +
        "association files must be served directly with no redirect",
    );
  }
  if (page.status !== 200) {
    problems.push(`${site.baseUrl}${path}: HTTP ${page.status}, expected 200`);
    return;
  }
  const contentType = headerValue(page.headers, "content-type") ?? "";
  if (!/application\/json/i.test(contentType)) {
    problems.push(`${site.baseUrl}${path}: content-type is ${contentType || "(missing)"}, expected application/json`);
  }
  if (/TEAMID/i.test(page.body)) {
    problems.push(`${site.baseUrl}${path}: still carries a TEAMID placeholder`);
  }
  const parsed = parseJson(page.body);
  if (parsed.error) {
    problems.push(`${site.baseUrl}${path}: not valid JSON (${parsed.error})`);
    return;
  }

  if (path === AASA) {
    const applinks = parsed.value?.applinks;
    if (!applinks || typeof applinks !== "object") {
      problems.push(`${site.baseUrl}${path}: no applinks object (empty AASA)`);
      return;
    }
    const details = Array.isArray(applinks.details) ? applinks.details : [];
    if (details.length === 0) {
      problems.push(`${site.baseUrl}${path}: applinks.details is empty (empty AASA)`);
      return;
    }
    // Apple's current format is `appIDs: [...]`; the shipped generator writes
    // the legacy single `appID: "TEAMID.bundle"`. Accept both, never skip.
    const appIDs = details.flatMap((detail) => detailAppIds(detail));
    if (appIDs.length === 0) {
      problems.push(`${site.baseUrl}${path}: no appIDs in applinks.details`);
      return;
    }
    // Apple requires `<10-character Team ID>.<bundle id>`. A bare suffix match
    // accepted ".com.burgonomics" (no Team ID) as if it were a real app id.
    const appIdPattern = new RegExp(
      `^[A-Z0-9]{10}${appIdSuffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
    );
    const matchesAppId = (appID) => appIdPattern.test(String(appID));
    if (!appIDs.some(matchesAppId)) {
      problems.push(`${site.baseUrl}${path}: no appID matches ${appIdPattern.source}`);
      return;
    }
    // W25-R4-F03: a right appID with `paths: ["*"]` (or missing /tickets/*)
    // still claims links the app cannot route. Pin the generator's exact path
    // set per app id.
    const expectedPaths = AASA_EXPECTED_PATHS[appIdSuffix] ?? [];
    const matchingDetails = details.filter((detail) =>
      detailAppIds(detail).some(matchesAppId),
    );
    const configuredPaths = [...new Set(matchingDetails.flatMap(detailPaths))];
    const missingPaths = expectedPaths.filter((candidate) => !configuredPaths.includes(candidate));
    const unexpectedPaths = configuredPaths.filter((candidate) => !expectedPaths.includes(candidate));
    if (missingPaths.length > 0) {
      problems.push(
        `${site.baseUrl}${path}: AASA paths missing ${missingPaths.join(", ")} ` +
          `(configured: ${configuredPaths.join(", ") || "(none)"})`,
      );
    }
    if (unexpectedPaths.length > 0) {
      problems.push(
        `${site.baseUrl}${path}: AASA paths not expected ${unexpectedPaths.join(", ")} ` +
          `(expected: ${expectedPaths.join(", ")})`,
      );
    }
    return;
  }

  // assetlinks.json
  const entries = Array.isArray(parsed.value) ? parsed.value : [];
  if (entries.length === 0) {
    problems.push(`${site.baseUrl}${path}: empty assetlinks array`);
    return;
  }
  const statements = entries.filter(
    (candidate) =>
      candidate &&
      typeof candidate === "object" &&
      candidate.target &&
      typeof candidate.target.package_name === "string" &&
      candidate.target.package_name,
  );
  if (statements.length === 0) {
    problems.push(`${site.baseUrl}${path}: no target for package ${packageName}`);
    return;
  }
  // Both apps share the hosting origins, so the shipped file lists BOTH
  // packages. Nothing outside that set may appear, and every package that does
  // appear must be a complete App Links statement: a package name alone is not a
  // verified statement - the namespace, the handle_all_urls relation and at
  // least one well-formed 32-byte certificate fingerprint must all be right, or
  // Google never verifies the domain.
  const allowedPackages = new Set([packageName, ...SHARED_HOST_APP_PACKAGE_NAMES]);
  for (const entry of statements) {
    const pkg = entry.target.package_name;
    if (!allowedPackages.has(pkg)) {
      problems.push(
        `${site.baseUrl}${path}: stray assetlinks package ${pkg} (allowed: ${[...allowedPackages].join(", ")})`,
      );
      continue;
    }
    if (entry.target.namespace !== "android_app") {
      problems.push(
        `${site.baseUrl}${path}: target.namespace is ${entry.target.namespace ?? "(missing)"}, expected android_app (${pkg})`,
      );
    }
    const relations = Array.isArray(entry.relation) ? entry.relation : [];
    if (!relations.includes("delegate_permission/common.handle_all_urls")) {
      problems.push(
        `${site.baseUrl}${path}: relation does not include delegate_permission/common.handle_all_urls ` +
          `for ${pkg} (got: ${relations.join(", ") || "(none)"})`,
      );
    }
    const fingerprints = Array.isArray(entry.target.sha256_cert_fingerprints)
      ? entry.target.sha256_cert_fingerprints
      : [];
    if (!fingerprints.some((fingerprint) => normalizeSha256Fingerprint(fingerprint))) {
      problems.push(`${site.baseUrl}${path}: no well-formed 32-byte SHA-256 certificate fingerprint for ${pkg}`);
    }
    for (const fingerprint of fingerprints) {
      if (!normalizeSha256Fingerprint(fingerprint)) {
        problems.push(
          `${site.baseUrl}${path}: malformed certificate fingerprint for ${pkg} ${String(fingerprint).slice(0, 24)}…`,
        );
      }
    }
  }
  if (!statements.some((entry) => entry.target.package_name === packageName)) {
    problems.push(`${site.baseUrl}${path}: no target for package ${packageName}`);
  }
}

/**
 * A static legal page: not the SPA shell, a real `<h1>`, and the
 * route-specific copy. Status/unreachable pages are reported by
 * statusProblems; this audits only a 200 body.
 */
function auditStaticLegalPage(site, path, problems) {
  const page = site.pages?.[path];
  if (!page || page.error || page.status !== 200) return;
  const body = String(page.body ?? "");
  if (looksLikeAppShell(body)) {
    problems.push(`${site.baseUrl}${path}: served the SPA app shell, not the static legal page`);
    return;
  }
  if (!/<h1\b[^>]*>[\s\S]*?<\/h1>/i.test(body)) {
    problems.push(`${site.baseUrl}${path}: no <h1> heading (not a rendered legal page)`);
  }
  if (path === "/legal/delete-account") {
    for (const { pattern, label } of DELETE_ACCOUNT_MARKERS) {
      if (!pattern.test(body)) problems.push(`${site.baseUrl}${path}: missing ${label}`);
    }
  }
  if (path === "/legal/" && !/(?:tech|support)@burgonomics\.com/i.test(body)) {
    problems.push(`${site.baseUrl}${path}: missing the support@burgonomics.com or tech@burgonomics.com contact`);
  }
}

function auditCustomer(site, problems) {
  for (const path of CUSTOMER_ROUTES) problems.push(...statusProblems(site, path));
  auditCsp(site, "/", problems);
  auditBundleProject(site, problems);
  auditAssociation(site, AASA, { appIdSuffix: ".com.burgonomics" }, problems);
  auditAssociation(site, ASSETLINKS, { packageName: "com.burgonomics" }, problems);

  // W24-R7-F02: a legal route must be the static legal page, not the SPA shell
  // (which answers every path with 200), and the account-deletion page must
  // carry Play's required deletion instructions.
  for (const path of STATIC_LEGAL_ROUTES) auditStaticLegalPage(site, path, problems);

  const base = normaliseBase(site.baseUrl);
  const unattachedDomainCheck = !isBurgonomicsComHost(base);
  const home = site.pages?.["/"];
  if (home && !home.error && home.status === 200) {
    const canonical = canonicalHref(home.body);
    const og = ogUrl(home.body);
    if (!canonical) {
      problems.push(`${site.baseUrl}/: no canonical link`);
    } else {
      const problem = urlSiteProblem(canonical, base);
      if (unattachedDomainCheck && /burgonomics\.com(?:[/:?#]|$)/i.test(canonical) && problem) {
        problems.push(`${site.baseUrl}/: canonical still points at the unattached burgonomics.com`);
      } else if (problem) {
        problems.push(`${site.baseUrl}/: canonical ${problem}`);
      }
    }
    if (!og) {
      problems.push(`${site.baseUrl}/: no og:url`);
    } else {
      const problem = urlSiteProblem(og, base);
      if (unattachedDomainCheck && /burgonomics\.com(?:[/:?#]|$)/i.test(og) && problem) {
        problems.push(`${site.baseUrl}/: og:url still points at the unattached burgonomics.com`);
      } else if (problem) {
        problems.push(`${site.baseUrl}/: og:url ${problem}`);
      }
    }
  }

  for (const path of CUSTOMER_ROUTES) {
    const page = site.pages?.[path];
    if (!page || page.error || page.status !== 200) continue;
    for (const { pattern, label } of STALE_LEGAL_FACTS) {
      if (pattern.test(page.body)) problems.push(`${site.baseUrl}${path}: still prints ${label}`);
    }
  }

  const terms = site.pages?.["/legal/terms"];
  if (terms && !terms.error && terms.status === 200) {
    if (INCLUSIVE_GST.test(terms.body)) {
      problems.push(`${site.baseUrl}/legal/terms: still claims GST-inclusive prices (owner decision 2026-12-16 made GST exclusive)`);
    }
    if (!/exclude[sd]?\s+GST/i.test(terms.body)) {
      problems.push(`${site.baseUrl}/legal/terms: does not state that prices exclude GST`);
    }
    if (!/added\s+at\s+checkout/i.test(terms.body)) {
      problems.push(`${site.baseUrl}/legal/terms: does not state that GST is added at checkout`);
    }
  }

  const privacy = site.pages?.["/legal/privacy"];
  if (privacy && !privacy.error && privacy.status === 200 && !/(?:tech|support)@burgonomics\.com/i.test(privacy.body)) {
    problems.push(`${site.baseUrl}/legal/privacy: temporary support@burgonomics.com or tech@burgonomics.com contact missing`);
  }
}

function auditPartner(site, problems) {
  for (const path of PARTNER_ROUTES) problems.push(...statusProblems(site, path));
  auditCsp(site, "/", problems);
  auditBundleProject(site, problems);
  auditAssociation(site, ASSETLINKS, { packageName: "com.burgonomics.partner" }, problems);
  // Unconditional, exactly like the customer audit: a missing/unreachable
  // partner AASA must fail the lane, not silently pass (W6-R7-F1).
  auditAssociation(site, AASA, { appIdSuffix: ".com.burgonomics.partner" }, problems);
}

/**
 * Pure auditor. `snapshot` is
 * `{ customer: { baseUrl, pages }, partner: { baseUrl, pages } }` where each
 * page is `{ status, headers, body }` or `{ error }`.
 */
export function auditLiveHosting(snapshot) {
  const problems = [];
  if (!snapshot?.customer?.pages) problems.push("customer snapshot missing");
  else auditCustomer(snapshot.customer, problems);
  if (!snapshot?.partner?.pages) problems.push("partner snapshot missing");
  else auditPartner(snapshot.partner, problems);
  return problems;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One page, with optional retry for CDN propagation right after a deploy. */
export async function fetchPage(url, { attempts = 1, delayMs = 0, fetchImpl = globalThis.fetch } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        headers: { "user-agent": "burgonomics-live-hosting-verifier" },
        signal: AbortSignal.timeout(20000),
      });
      const body = await response.text();
      const headers = {};
      for (const [key, value] of response.headers) headers[key.toLowerCase()] = value;
      // W25-R4-F03: keep the final URL. `redirect: "follow"` hides a redirect,
      // but Apple/Google require the association files to answer directly.
      const finalUrl = typeof response.url === "string" && response.url ? response.url : url;
      const redirected = Boolean(response.redirected) || finalUrl !== url;
      // Retry any failure status: right after a deploy the CDN can still 404 a
      // freshly uploaded route. A real failure exhausts the bounded attempts.
      if (response.status >= 400 && attempt < attempts) {
        lastError = new Error(`HTTP ${response.status}`);
      } else {
        return { status: response.status, headers, body, finalUrl, redirected };
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Fetch the JavaScript the HTML eagerly loads, then the env/firebase/main
 * chunks those bundles import. Every queued path gets an entry - success or
 * error - so the auditor can never pass by omission. Only same-origin assets
 * are fetched; a third-party script is not part of this bundle.
 */
async function collectBundleAssets(siteBase, html, { fetchImpl, attempts, delayMs }) {
  const assets = {};
  const queue = eagerScriptAssets(html);
  const seen = new Set();
  const base = new URL(`${normaliseBase(siteBase)}/`);
  let truncated = false;
  while (queue.length > 0) {
    const assetPath = queue.shift();
    if (seen.has(assetPath)) continue;
    if (seen.size >= MAX_BUNDLE_ASSETS) {
      truncated = true;
      break;
    }
    seen.add(assetPath);
    const url = new URL(assetPath, base);
    if (url.origin !== base.origin) continue;
    try {
      const asset = await fetchPage(url.href, { attempts, delayMs, fetchImpl });
      assets[assetPath] = asset;
      for (const next of projectAssetReferences(asset.body)) {
        if (!seen.has(next)) queue.push(next);
      }
    } catch (error) {
      assets[assetPath] = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { assets, truncated };
}

/** Network collection; every failure becomes a page error, never a skip. */
export async function collectSnapshot({
  customerBase = DEFAULT_CUSTOMER_BASE,
  partnerBase = DEFAULT_PARTNER_BASE,
  fetchImpl = globalThis.fetch,
  attempts = 5,
  delayMs = 5000,
} = {}) {
  const fetchInto = async (site, paths) => {
    const pages = {};
    for (const path of paths) {
      const url = `${normaliseBase(site)}${path}`;
      try {
        pages[path] = await fetchPage(url, { attempts, delayMs, fetchImpl });
      } catch (error) {
        pages[path] = { error: error instanceof Error ? error.message : String(error) };
      }
    }
    const home = pages["/"];
    const bundle =
      home && !home.error && home.status === 200
        ? await collectBundleAssets(site, home.body, { fetchImpl, attempts, delayMs })
        : { assets: {}, truncated: false };
    return { baseUrl: site, pages, bundle };
  };
  const customerPaths = [...CUSTOMER_ROUTES, AASA, ASSETLINKS];
  const partnerPaths = [...PARTNER_ROUTES, AASA, ASSETLINKS];
  return {
    customer: await fetchInto(customerBase, customerPaths),
    partner: await fetchInto(partnerBase, partnerPaths),
  };
}

export async function main({
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = globalThis.fetch,
  attempts = 5,
  delayMs = 5000,
} = {}) {
  const snapshot = await collectSnapshot({
    customerBase: env.CUSTOMER_SITE_BASE || DEFAULT_CUSTOMER_BASE,
    partnerBase: env.PARTNER_SITE_BASE || DEFAULT_PARTNER_BASE,
    fetchImpl,
    attempts,
    delayMs,
  });
  const problems = auditLiveHosting(snapshot);
  if (problems.length === 0) {
    stdout.write(
      `live hosting OK: ${snapshot.customer.baseUrl} + ${snapshot.partner.baseUrl} ` +
        `(${CUSTOMER_ROUTES.length + PARTNER_ROUTES.length} routes, legal/canonical/CSP/associations, production bundle)\n`,
    );
    return 0;
  }
  stderr.write(`LIVE HOSTING FAILED — ${problems.length} stale/missing fact(s):\n`);
  for (const problem of problems) stderr.write(`  - ${problem}\n`);
  stderr.write("Fix the app repo, redeploy hosting, and re-run this check. Do not retry a deploy in a loop.\n");
  return 1;
}

/** True when argv[1] names this verifier, regardless of symlink/case spelling. */
export function isMainEntry(argv1) {
  return typeof argv1 === "string" && argv1.toLowerCase().endsWith("verify-live-hosting.mjs");
}

if (isMainEntry(process.argv[1])) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      process.stderr.write(`FAIL (cannot verify live hosting): ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    });
}
