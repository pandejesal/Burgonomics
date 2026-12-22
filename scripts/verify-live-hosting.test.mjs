/**
 * Hermetic tests for scripts/verify-live-hosting.mjs — the post-deploy check
 * that the LIVE customer/partner Firebase Hosting sites serve the fixed legal
 * copy, canonical URLs, CSP and association files.
 *
 *   node --test scripts/verify-live-hosting.test.mjs
 *
 * Zero dependencies, zero network: the auditor is pure and every fetch case
 * injects a fake implementation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CUSTOMER_ROUTES,
  DEFAULT_CUSTOMER_BASE,
  DEFAULT_PARTNER_BASE,
  INCLUSIVE_GST,
  PARTNER_ROUTES,
  auditLiveHosting,
  collectSnapshot,
  cspDirectives,
  duplicateCspDirectives,
  eagerScriptAssets,
  fetchPage,
  isMainEntry,
  main,
  normalizeSha256Fingerprint,
  projectAssetReferences,
  urlSiteProblem,
} from "./verify-live-hosting.mjs";

/** The CSP firebase.json ships for burgonomics-app (no unsafe-inline/eval). */
const CUSTOMER_CSP =
  "default-src 'self'; script-src 'self' https://checkout.razorpay.com https://*.razorpay.com https://www.google.com https://recaptcha.google.com https://www.gstatic.com https://apis.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: https:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com https://*.razorpay.com https://*.googleapis.com https://*.gstatic.com https://*.firebaseio.com wss://*.firebaseio.com https://*.cloudfunctions.net https://www.google.com https://nominatim.openstreetmap.org; frame-src https://checkout.razorpay.com https://*.razorpay.com https://api.razorpay.com https://www.google.com https://recaptcha.google.com https://*.firebaseapp.com; frame-ancestors 'self'; object-src 'none'; base-uri 'self'";

const PARTNER_CSP =
  "default-src 'self'; script-src 'self' https://www.google.com https://recaptcha.google.com https://www.gstatic.com https://apis.google.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https://*.googleapis.com https://*.gstatic.com https://*.firebaseio.com wss://*.firebaseio.com https://*.cloudfunctions.net https://www.google.com; frame-src 'self' https://www.google.com https://recaptcha.google.com https://*.firebaseapp.com; frame-ancestors 'self'; object-src 'none'; base-uri 'self'";

/** 25C963BC… — the partner release certificate fingerprint registered in assetlinks. */
const CERT_FINGERPRINT =
  "25:C9:63:BC:E4:6F:15:A4:0B:2D:D6:34:88:6F:83:25:BA:D4:34:32:8F:8C:CC:A7:83:68:73:62:8E:C3:CF:D7";
/** 153F300D… — the customer release certificate fingerprint registered in assetlinks. */
const CUSTOMER_CERT_FINGERPRINT =
  "15:3F:30:0D:12:CB:D6:8C:A2:2C:D6:C7:1C:32:41:41:C6:47:A2:4B:47:0C:BD:6C:3E:54:C3:FD:A6:E5:CD:54";

const HOME_HTML = [
  "<!doctype html><html><head>",
  `<link rel="canonical" href="${DEFAULT_CUSTOMER_BASE}/" />`,
  '<meta property="og:title" content="BURGONOMICS" />',
  `<meta property="og:url" content="${DEFAULT_CUSTOMER_BASE}/" />`,
  "</head><body><div id=\"root\"></div>",
  '<script type="module" src="/assets/index-prod.js"></script>',
  "</body></html>",
].join("");

/** Headers of a JavaScript bundle asset. */
const JS_HEADERS = { "content-type": "application/javascript" };

/**
 * What a correct production deploy serves: the HTML entry imports its
 * env/firebase chunks and those chunks name the production Firebase project.
 * A staging build names burgonomics-7faa8 here even when the host is right.
 */
function productionBundle() {
  return {
    truncated: false,
    assets: {
      "/assets/index-prod.js": page(
        'import "./env-prod.js"; import "./firebase-prod.js";',
        { headers: JS_HEADERS },
      ),
      "/assets/env-prod.js": page('const projectId = "burgonomics-prod";', {
        headers: JS_HEADERS,
      }),
      "/assets/firebase-prod.js": page('projectId: "burgonomics-prod"', {
        headers: JS_HEADERS,
      }),
    },
  };
}

const TERMS_HTML =
  "<!doctype html><html><body><h1>Terms of Use</h1><p>All prices are in Indian Rupees and exclude GST. " +
  "GST at 5% (CGST 2.5% + SGST 2.5%) is added at checkout, including on the packaging fee, " +
  "and is shown in the bill breakup before you pay.</p></body></html>";

const PRIVACY_HTML =
  "<!doctype html><html><body><h1>Privacy Policy</h1><p>Privacy, grievance and nodal requests: " +
  "<a href=\"mailto:support@burgonomics.com\">support@burgonomics.com</a>.</p></body></html>";

const LEGAL_INDEX_HTML =
  '<!doctype html><html><body><h1>Legal documents</h1>' +
  '<p>Support, privacy &amp; grievance: support@burgonomics.com</p>' +
  '<nav><a href="/legal/privacy">Privacy Policy</a></nav></body></html>';

const DELETE_ACCOUNT_HTML = [
  "<!doctype html><html><head><title>Delete your account — Burgonomics</title></head><body>",
  "<h1>Delete your account</h1>",
  "<h2>Option 1 — Delete your account in the app (fastest)</h2>",
  "<h2>Option 2 — Request deletion by email</h2>",
  '<p>Email <a href="mailto:support@burgonomics.com">support@burgonomics.com</a>.</p>',
  "</body></html>",
].join("");

const legalPage = (heading) =>
  `<!doctype html><html><body><h1>${heading}</h1><p>Contact support@burgonomics.com.</p></body></html>`;

/** The Firebase Hosting SPA fallback: HTTP 200 with no legal copy. */
const SPA_SHELL_HTML = [
  "<!doctype html><html><head>",
  "<title>BURGONOMICS — The House of DAMN GOOD BURGERS</title>",
  "</head><body><div id=\"app\"></div>",
  '<script type="module" src="/assets/index-BkJpxcw_.js"></script>',
  "</body></html>",
].join("");

/**
 * The Universal Link paths the shipped generators write for each app id
 * (`scripts/generate-aasa.mjs` in both app repos).
 */
const AASA_PATHS = {
  customer: ["/orders/*", "/menu/*", "/profile/*"],
  partner: ["/orders/*", "/tickets/*"],
};

const aasaBody = (appId, paths = AASA_PATHS.customer) =>
  JSON.stringify({
    applinks: {
      apps: [],
      details: [
        {
          appID: appId,
          paths,
        },
      ],
    },
  });

const assetlinksBody = (packageName, fingerprint = CERT_FINGERPRINT) =>
  JSON.stringify([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: packageName,
        sha256_cert_fingerprints: [fingerprint],
      },
    },
  ]);

/**
 * What both hosting sites actually serve: a statement for BOTH shipped apps
 * (customer + partner), each with its release-certificate fingerprint.
 */
const SHIPPED_ASSETLINKS = JSON.stringify([
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "com.burgonomics",
      sha256_cert_fingerprints: [CUSTOMER_CERT_FINGERPRINT],
    },
  },
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "com.burgonomics.partner",
      sha256_cert_fingerprints: [CERT_FINGERPRINT],
    },
  },
]);

function page(body, { status = 200, headers = {}, ...rest } = {}) {
  return { status, headers, body, ...rest };
}

function goodCustomerSite(overrides = {}) {
  const pages = {
    "/": page(HOME_HTML, { headers: { "content-security-policy": CUSTOMER_CSP } }),
    "/legal/": page(LEGAL_INDEX_HTML),
    "/legal/terms": page(TERMS_HTML),
    "/legal/privacy": page(PRIVACY_HTML),
    "/legal/grievance": page(legalPage("Grievance Redressal")),
    "/legal/refund-policy": page(legalPage("Refund &amp; Cancellation Policy")),
    "/legal/delete-account": page(DELETE_ACCOUNT_HTML),
    "/.well-known/apple-app-site-association": page(aasaBody("ABCDE12345.com.burgonomics"), {
      headers: { "content-type": "application/json" },
    }),
    "/.well-known/assetlinks.json": page(SHIPPED_ASSETLINKS, {
      headers: { "content-type": "application/json" },
    }),
    ...overrides,
  };
  return { baseUrl: DEFAULT_CUSTOMER_BASE, pages, bundle: productionBundle() };
}

function goodPartnerSite(overrides = {}) {
  const pages = {
    "/": page("<!doctype html><html><body>Partner</body></html>", {
      headers: { "content-security-policy": PARTNER_CSP },
    }),
    "/terms": page("<p>Partner Terms/EULA</p>"),
    "/privacy": page("<h1>Partner Privacy Policy</h1><p>Staff/operator accounts.</p>"),
    "/support": page("<h1>Partner Support</h1><p>Refunds, account requests.</p>"),
    "/.well-known/apple-app-site-association": page(aasaBody("ABCDE12345.com.burgonomics.partner", AASA_PATHS.partner), {
      headers: { "content-type": "application/json" },
    }),
    "/.well-known/assetlinks.json": page(SHIPPED_ASSETLINKS, {
      headers: { "content-type": "application/json" },
    }),
    ...overrides,
  };
  return { baseUrl: DEFAULT_PARTNER_BASE, pages, bundle: productionBundle() };
}

const goodSnapshot = () => ({ customer: goodCustomerSite(), partner: goodPartnerSite() });

test("the fixed live sites pass every check", () => {
  assert.deepEqual(auditLiveHosting(goodSnapshot()), []);
});

test("customer routes cover the legal index, the four legal pages, delete-account and home", () => {
  for (const path of ["/", "/legal/", "/legal/terms", "/legal/privacy", "/legal/grievance", "/legal/refund-policy", "/legal/delete-account"]) {
    assert.ok(CUSTOMER_ROUTES.includes(path), `missing customer route ${path}`);
  }
  assert.deepEqual(PARTNER_ROUTES, ["/", "/terms", "/privacy", "/support"]);
});

test("REGRESSION: PARTNER_ROUTES covers every partner URL named in the store docs", () => {
  const named = new Set();
  for (const rel of ["STORE_SUBMISSION_GUIDE.md", "client-handover/STORE_SUBMISSION_CHECKLIST.md"]) {
    const text = readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
    for (const match of text.matchAll(/https:\/\/burgonomics-partner-prod\.web\.app(\/[A-Za-z0-9/_?=&.-]*)?/g)) {
      const route = (match[1] ?? "/").replace(/[?#].*$/, "").replace(/\/+$/, "") || "/";
      named.add(route);
    }
  }
  assert.ok(named.size >= 3, `expected the partner store URLs, found: ${[...named].join(", ")}`);
  const missing = [...named].filter((route) => !PARTNER_ROUTES.includes(route));
  assert.deepEqual(missing, [], `PARTNER_ROUTES must cover the store-facing partner URLs: ${missing.join(", ")}`);
});

test("REGRESSION: a 404 on the partner /privacy route fails the live check", () => {
  const snapshot = goodSnapshot();
  snapshot.partner.pages["/privacy"] = page("Not Found", { status: 404 });
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => p.includes(`${DEFAULT_PARTNER_BASE}/privacy`) && /HTTP 404/.test(p)),
    problems.join("\n"),
  );
});

test("REGRESSION — an SPA shell served at a legal route fails (HTTP 200 is not content)", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/legal/delete-account"] = page(SPA_SHELL_HTML);
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => p.includes("/legal/delete-account") && /SPA app shell/.test(p)),
    problems.join("\n"),
  );

  // A 200 page with no shell markers but no heading is not a legal page either.
  snapshot.customer.pages["/legal/delete-account"] = page("<p>Delete your account</p>");
  assert.ok(
    auditLiveHosting(snapshot).some((p) => p.includes("/legal/delete-account") && /no <h1>/.test(p)),
    "a page without an h1 must be rejected",
  );
});

test("REGRESSION — a delete-account page without the deletion steps fails", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/legal/delete-account"] = page(
    "<!doctype html><html><body><h1>Account</h1><p>Contact us.</p></body></html>",
  );
  const problems = auditLiveHosting(snapshot);
  for (const fragment of ['"Delete your account"', '"Option 1"', "support@burgonomics.com"]) {
    assert.ok(problems.some((p) => p.includes(fragment)), `missing problem for ${fragment}:\n${problems.join("\n")}`);
  }
});

test("REGRESSION — the pre-2026-12-19 live legal bundle fails every content check", () => {
  // Observed live on 2026-12-20: stale privacy copy (privacy@/nodal@/DPO/
  // [TO BE SUPPLIED]/"No international transfer"), a stale legal index footer,
  // and an SPA shell at /legal/delete-account.
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/legal/privacy"] = page(
    "<h1>Privacy Policy</h1><p>Grievance email privacy@burgonomics.com · nodal@burgonomics.com</p>" +
      "<p>[TO BE SUPPLIED: Grievance Officer] Data Protection Officer. No international transfer.</p>",
  );
  snapshot.customer.pages["/legal/"] = page(
    "<h1>Legal documents</h1><p>Support: support@burgonomics.com · Grievance: privacy@burgonomics.com · Nodal: nodal@burgonomics.com</p>",
  );
  snapshot.customer.pages["/legal/delete-account"] = page(SPA_SHELL_HTML);
  const problems = auditLiveHosting(snapshot);
  for (const fragment of [
    "privacy@burgonomics.com",
    "nodal@burgonomics.com",
    "Data Protection Officer",
    "TO BE SUPPLIED",
    "SPA app shell",
  ]) {
    assert.ok(problems.some((p) => p.includes(fragment)), `missing problem for ${fragment}:\n${problems.join("\n")}`);
  }
});

test("REGRESSION — GST-inclusive Terms copy fails the live check", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/legal/terms"] = page(
    "<p>Menu prices include GST at 5%. Taxes are included in the price.</p>",
  );
  const problems = auditLiveHosting(snapshot);
  assert.ok(problems.some((p) => /GST-inclusive/.test(p)), problems.join("\n"));
  assert.equal(INCLUSIVE_GST.test("All prices exclude GST; GST is added at checkout."), false);
});

test("REGRESSION — the stale legal facts fail (mailboxes, DPO, placeholder, masked FSSAI)", () => {
  const stale = {
    "/legal/privacy": page(
      "<p>privacy@burgonomics.com · nodal@burgonomics.com · Data Protection Officer</p>",
    ),
    "/legal/terms": page("<p>[TO BE SUPPLIED: FSSAI] 1072XXXXXXXXXX</p>"),
  };
  const problems = auditLiveHosting({ customer: goodCustomerSite(stale), partner: goodPartnerSite() });
  for (const fragment of [
    "privacy@burgonomics.com",
    "nodal@burgonomics.com",
    "Data Protection Officer",
    "TO BE SUPPLIED",
  ]) {
    assert.ok(problems.some((p) => p.includes(fragment)), `missing stale-fact problem for ${fragment}:\n${problems.join("\n")}`);
  }
  assert.ok(
    problems.some((p) => p.includes("/legal/terms") && p.includes("1072")),
    problems.join("\n"),
  );
});

test("REGRESSION — a weak CSP (unsafe-inline/unsafe-eval script) fails", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self'; frame-ancestors 'self'; object-src 'none'",
    },
  });
  const problems = auditLiveHosting(snapshot);
  assert.ok(problems.some((p) => /script-src still allows 'unsafe-inline'/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /'unsafe-eval'/.test(p)), problems.join("\n"));
});

test("a missing CSP header fails", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/"] = page(HOME_HTML);
  assert.ok(auditLiveHosting(snapshot).some((p) => /no Content-Security-Policy/.test(p)));
});

test("REGRESSION — an empty AASA / TEAMID placeholder fails", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/.well-known/apple-app-site-association"] = page(
    JSON.stringify({ applinks: { apps: [], details: [] } }),
    { headers: { "content-type": "application/json" } },
  );
  let problems = auditLiveHosting(snapshot);
  assert.ok(problems.some((p) => /applinks\.details is empty/.test(p)), problems.join("\n"));

  snapshot.customer.pages["/.well-known/apple-app-site-association"] = page(
    JSON.stringify({ applinks: { details: [{ appID: "TEAMID.com.burgonomics", paths: ["*"] }] } }),
    { headers: { "content-type": "application/json" } },
  );
  problems = auditLiveHosting(snapshot);
  assert.ok(problems.some((p) => /TEAMID placeholder/.test(p)), problems.join("\n"));
});

test("canonical/og pointing away from the web.app site fails", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/"] = page(
    '<link rel="canonical" href="https://burgonomics.com/" /><meta property="og:url" content="https://burgonomics.com/" />',
    { headers: { "content-security-policy": CUSTOMER_CSP } },
  );
  const problems = auditLiveHosting(snapshot);
  // W7-R7-F9: the unattached-domain diagnosis used to be unreachable behind the
  // generic "expected <base>" branch; burgonomics.com must get its own message.
  assert.ok(
    problems.some((p) => p.includes("canonical still points at the unattached burgonomics.com")),
    problems.join("\n"),
  );
  assert.ok(
    problems.some((p) => p.includes("og:url still points at the unattached burgonomics.com")),
    problems.join("\n"),
  );
  // A canonical that points at some OTHER host keeps the generic message.
  const otherHost = goodSnapshot();
  otherHost.customer.pages["/"] = page(
    '<link rel="canonical" href="https://example.invalid/" /><meta property="og:url" content="https://example.invalid/" />',
    { headers: { "content-security-policy": CUSTOMER_CSP } },
  );
  const otherProblems = auditLiveHosting(otherHost);
  assert.ok(
    otherProblems.some((p) => p.includes("canonical points at https://example.invalid/")),
    otherProblems.join("\n"),
  );
  assert.ok(
    !otherProblems.some((p) => /unattached burgonomics\.com/.test(p)),
    otherProblems.join("\n"),
  );
});

test("burgonomics.com is not flagged when it IS the audited custom domain", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.baseUrl = "https://burgonomics.com";
  snapshot.customer.pages["/"] = page(
    '<link rel="canonical" href="https://burgonomics.com/" /><meta property="og:url" content="https://burgonomics.com/" />',
    { headers: { "content-security-policy": CUSTOMER_CSP } },
  );
  const problems = auditLiveHosting(snapshot).filter((p) => /burgonomics\.com/.test(p));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("a non-200 legal route fails", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/legal/grievance"] = page("Not found", { status: 404 });
  assert.ok(auditLiveHosting(snapshot).some((p) => /legal\/grievance: HTTP 404/.test(p)));
});

test("empty assetlinks / wrong package fails", () => {
  const snapshot = goodSnapshot();
  snapshot.partner.pages["/.well-known/assetlinks.json"] = page("[]", {
    headers: { "content-type": "application/json" },
  });
  assert.ok(auditLiveHosting(snapshot).some((p) => /empty assetlinks array/.test(p)));

  snapshot.partner.pages["/.well-known/assetlinks.json"] = page(assetlinksBody("com.burgonomics"), {
    headers: { "content-type": "application/json" },
  });
  assert.ok(
    auditLiveHosting(snapshot).some((p) => /no target for package com\.burgonomics\.partner/.test(p)),
  );
});

test("a wrong association content-type fails (iOS rejects a non-JSON AASA)", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/.well-known/apple-app-site-association"] = page(
    aasaBody("ABCDE12345.com.burgonomics"),
    { headers: { "content-type": "text/html" } },
  );
  assert.ok(auditLiveHosting(snapshot).some((p) => /expected application\/json/.test(p)));
});

/**
 * W6-R7-F1: the partner AASA was audited only when the fetch returned 200, so
 * a 404 or an unreachable partner host silently PASSED the lane. The partner
 * association is now audited unconditionally, exactly like the customer one.
 */
test("REGRESSION — a missing partner AASA (HTTP 404) fails the live check", () => {
  const snapshot = goodSnapshot();
  snapshot.partner.pages["/.well-known/apple-app-site-association"] = page("Not Found", { status: 404 });
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => p.includes(DEFAULT_PARTNER_BASE) && /apple-app-site-association: HTTP 404/.test(p)),
    problems.join("\n"),
  );
});

test("REGRESSION — an unreachable partner AASA (fetch error) fails the live check", () => {
  const snapshot = goodSnapshot();
  snapshot.partner.pages["/.well-known/apple-app-site-association"] = {
    error: "ECONNRESET",
  };
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => p.includes(DEFAULT_PARTNER_BASE) && /unreachable \(ECONNRESET\)/.test(p)),
    problems.join("\n"),
  );
});

test("REGRESSION — a partner AASA that was never fetched fails the live check", () => {
  const snapshot = goodSnapshot();
  delete snapshot.partner.pages["/.well-known/apple-app-site-association"];
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => p.includes(DEFAULT_PARTNER_BASE) && /apple-app-site-association: not fetched/.test(p)),
    problems.join("\n"),
  );
});

test("cspDirectives parses directive token lists", () => {
  const directives = cspDirectives(CUSTOMER_CSP);
  assert.equal(directives.get("script-src")[0], "'self'");
  assert.ok(directives.get("frame-ancestors").includes("'self'"));
  assert.deepEqual(cspDirectives(""), new Map());
});

test("fetchPage retries a transient 5xx and then succeeds", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return { status: 503, headers: new Headers(), text: async () => "busy" };
    return { status: 200, headers: new Headers({ "content-type": "text/html" }), text: async () => "ok" };
  };
  const result = await fetchPage("https://example.test/", { attempts: 2, delayMs: 0, fetchImpl });
  assert.equal(calls, 2);
  assert.equal(result.status, 200);
  assert.equal(result.body, "ok");
});

test("collectSnapshot turns an unreachable site into a fail-closed page error", async () => {
  const fetchImpl = async () => {
    throw new Error("ECONNREFUSED");
  };
  const snapshot = await collectSnapshot({
    customerBase: DEFAULT_CUSTOMER_BASE,
    partnerBase: DEFAULT_PARTNER_BASE,
    fetchImpl,
    attempts: 1,
    delayMs: 0,
  });
  assert.match(snapshot.customer.pages["/"].error, /ECONNREFUSED/);
  const problems = auditLiveHosting(snapshot);
  assert.ok(problems.some((p) => /unreachable \(ECONNREFUSED\)/.test(p)), problems.join("\n"));
});

test("main exits 0 on a fixed live snapshot and 1 on a stale one (fail closed)", async () => {
  const stdout = { write() {} };
  const capture = () => {
    let text = "";
    return { stderr: { write: (value) => { text += value; } }, text: () => text };
  };

  const good = capture();
  const goodCode = await main({
    env: {},
    stdout,
    stderr: good.stderr,
    attempts: 1,
    delayMs: 0,
    fetchImpl: async (url) => {
      const mapped = new Map([
        [`${DEFAULT_CUSTOMER_BASE}/`, HOME_HTML],
        [`${DEFAULT_CUSTOMER_BASE}/legal/`, LEGAL_INDEX_HTML],
        [`${DEFAULT_CUSTOMER_BASE}/legal/terms`, TERMS_HTML],
        [`${DEFAULT_CUSTOMER_BASE}/legal/privacy`, PRIVACY_HTML],
        [`${DEFAULT_CUSTOMER_BASE}/legal/grievance`, legalPage("Grievance Redressal")],
        [`${DEFAULT_CUSTOMER_BASE}/legal/refund-policy`, legalPage("Refund &amp; Cancellation Policy")],
        [`${DEFAULT_CUSTOMER_BASE}/legal/delete-account`, DELETE_ACCOUNT_HTML],
        [`${DEFAULT_PARTNER_BASE}/`, '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/index-partner.js"></script></body></html>'],
        [`${DEFAULT_PARTNER_BASE}/terms`, "<p>terms</p>"],
      ]);
      const headers = new Headers();
      if (url.endsWith(".well-known/apple-app-site-association")) {
        headers.set("content-type", "application/json");
        return {
          status: 200,
          headers,
          text: async () =>
            url.startsWith(DEFAULT_CUSTOMER_BASE)
              ? aasaBody("ABCDE12345.com.burgonomics", AASA_PATHS.customer)
              : aasaBody("ABCDE12345.com.burgonomics.partner", AASA_PATHS.partner),
        };
      }
      if (url.endsWith(".well-known/assetlinks.json")) {
        headers.set("content-type", "application/json");
        return {
          status: 200,
          headers,
          text: async () =>
            assetlinksBody(url.startsWith(DEFAULT_CUSTOMER_BASE) ? "com.burgonomics" : "com.burgonomics.partner"),
        };
      }
      if (url === `${DEFAULT_CUSTOMER_BASE}/` || url === `${DEFAULT_PARTNER_BASE}/`) {
        headers.set(
          "content-security-policy",
          url.startsWith(DEFAULT_CUSTOMER_BASE) ? CUSTOMER_CSP : PARTNER_CSP,
        );
      }
      if (url.includes("/assets/")) {
        headers.set("content-type", "application/javascript");
        return { status: 200, headers, text: async () => 'const projectId = "burgonomics-prod";' };
      }
      return { status: 200, headers, text: async () => mapped.get(url) ?? "<p>ok</p>" };
    },
  });
  assert.equal(goodCode, 0, good.text());
  assert.deepEqual(good.text(), "");

  const stale = capture();
  const staleCode = await main({
    env: {},
    stdout,
    stderr: stale.stderr,
    attempts: 1,
    delayMs: 0,
    fetchImpl: async () => ({ status: 404, headers: new Headers(), text: async () => "missing" }),
  });
  assert.equal(staleCode, 1);
  assert.match(stale.text(), /LIVE HOSTING FAILED/);
  assert.match(stale.text(), /HTTP 404/);
});

// --- W25-R4-F01: duplicated CSP directives ---------------------------------

test("REGRESSION cspDirectives keeps the FIRST occurrence and duplicateCspDirectives reports repeats", () => {
  const duplicated = "script-src 'self'; script-src 'unsafe-inline'";
  assert.deepEqual(cspDirectives(duplicated).get("script-src"), ["'self'"], "the first occurrence is what a browser enforces");
  assert.deepEqual(duplicateCspDirectives(duplicated), ["script-src"]);
  assert.deepEqual(duplicateCspDirectives(CUSTOMER_CSP), [], "a single occurrence is not a duplicate");
});

test("REGRESSION a duplicated CSP directive fails the live audit whichever copy is stronger", () => {
  const base = "default-src 'self'; frame-ancestors 'self'; object-src 'none'";
  const weakFirst = goodSnapshot();
  weakFirst.customer.pages["/"] = page(HOME_HTML, {
    headers: { "content-security-policy": `script-src 'unsafe-inline'; script-src 'self'; ${base}` },
  });
  const weakProblems = auditLiveHosting(weakFirst);
  assert.ok(weakProblems.some((p) => /repeats the script-src directive/.test(p)), weakProblems.join("\n"));
  assert.ok(
    weakProblems.some((p) => /script-src still allows 'unsafe-inline'/.test(p)),
    `weak-first must be audited as weak:\n${weakProblems.join("\n")}`,
  );

  const strongFirst = goodSnapshot();
  strongFirst.customer.pages["/"] = page(HOME_HTML, {
    headers: { "content-security-policy": `script-src 'self'; script-src 'unsafe-inline'; ${base}` },
  });
  const strongProblems = auditLiveHosting(strongFirst);
  assert.ok(strongProblems.some((p) => /repeats the script-src directive/.test(p)), strongProblems.join("\n"));
  assert.ok(
    !strongProblems.some((p) => /script-src still allows 'unsafe-inline'/.test(p)),
    `the ignored second occurrence must not be audited as effective:\n${strongProblems.join("\n")}`,
  );

  // The shipped single-directive CSP stays clean.
  assert.deepEqual(auditLiveHosting(goodSnapshot()), []);
});

// --- W25-R4-F02: canonical/og origin comparison ----------------------------

test("REGRESSION a canonical/og lookalike host fails the origin comparison", () => {
  const lookalike = `${DEFAULT_CUSTOMER_BASE}.evil.example/`;
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/"] = page(
    `<link rel="canonical" href="${lookalike}" /><meta property="og:url" content="${lookalike}" />`,
    { headers: { "content-security-policy": CUSTOMER_CSP } },
  );
  const problems = auditLiveHosting(snapshot);
  assert.ok(problems.some((p) => /canonical points at .*evil\.example/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /og:url points at .*evil\.example/.test(p)), problems.join("\n"));

  // Fail closed on an unparseable value, keep the expected path for real URLs.
  assert.equal(urlSiteProblem("not a url", DEFAULT_CUSTOMER_BASE), "is not a parseable URL: not a url");
  assert.equal(urlSiteProblem(`${DEFAULT_CUSTOMER_BASE}/legal/privacy`, DEFAULT_CUSTOMER_BASE), undefined);
  assert.ok(urlSiteProblem("https://example.invalid/", DEFAULT_CUSTOMER_BASE)?.includes("expected origin"));
  // The shipped snapshot still passes.
  assert.deepEqual(auditLiveHosting(goodSnapshot()), []);
});

// --- W25-R4-F03: association files -----------------------------------------

test("REGRESSION a redirected association file fails the live audit", async () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/.well-known/apple-app-site-association"] = page(
    aasaBody("ABCDE12345.com.burgonomics"),
    {
      headers: { "content-type": "application/json" },
      finalUrl: `${DEFAULT_CUSTOMER_BASE}/index.html`,
      redirected: true,
    },
  );
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => /redirected .*association files must be served directly/.test(p)),
    problems.join("\n"),
  );

  // fetchPage records the final URL and the redirect flag.
  const fetched = await fetchPage(`${DEFAULT_CUSTOMER_BASE}/.well-known/apple-app-site-association`, {
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers(),
      redirected: true,
      url: `${DEFAULT_CUSTOMER_BASE}/index.html`,
      text: async () => "{}",
    }),
  });
  assert.equal(fetched.redirected, true);
  assert.equal(fetched.finalUrl, `${DEFAULT_CUSTOMER_BASE}/index.html`);
});

test("REGRESSION an AASA wildcard or a missing Universal Link path fails", () => {
  const association = "/.well-known/apple-app-site-association";
  const json = { headers: { "content-type": "application/json" } };

  const wildcard = goodSnapshot();
  wildcard.customer.pages[association] = page(aasaBody("ABCDE12345.com.burgonomics", ["*"]), json);
  let problems = auditLiveHosting(wildcard);
  assert.ok(problems.some((p) => /AASA paths missing \/orders\/\*/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /AASA paths not expected \*/.test(p)), problems.join("\n"));

  const missingTickets = goodSnapshot();
  missingTickets.partner.pages[association] = page(
    aasaBody("ABCDE12345.com.burgonomics.partner", ["/orders/*"]),
    json,
  );
  problems = auditLiveHosting(missingTickets);
  assert.ok(problems.some((p) => /AASA paths missing \/tickets\/\*/.test(p)), problems.join("\n"));

  // The shipped path set passes for both apps.
  assert.deepEqual(auditLiveHosting(goodSnapshot()), []);
});

test("REGRESSION: an AASA appID must be a 10-character team id + exact expected bundle suffix", () => {
  const association = "/.well-known/apple-app-site-association";
  const json = { headers: { "content-type": "application/json" } };
  const cases = [
    ["customer", ".com.burgonomics", AASA_PATHS.customer],
    ["customer", "abcde12345.com.burgonomics", AASA_PATHS.customer],
    ["customer", "ABCDE1234.com.burgonomics", AASA_PATHS.customer],
    ["customer", "ABCDE123456.com.burgonomics", AASA_PATHS.customer],
    ["customer", "ABCDE12345.com.burgonomics.partner", AASA_PATHS.customer],
    ["customer", "TEAMID.com.burgonomics", AASA_PATHS.customer],
    ["partner", ".com.burgonomics.partner", AASA_PATHS.partner],
    ["partner", "ABCDE12345.com.burgonomics", AASA_PATHS.partner],
  ];
  for (const [site, appId, paths] of cases) {
    const snapshot = goodSnapshot();
    snapshot[site].pages[association] = page(aasaBody(appId, paths), json);
    const problems = auditLiveHosting(snapshot);
    assert.ok(
      problems.some(
        (problem) => problem.includes(association) && /no appID matches/.test(problem),
      ),
      `${site} ${appId}: ${problems.join("\n")}`,
    );
  }
  // The generator's real 10-character team id format still passes for both apps.
  assert.deepEqual(auditLiveHosting(goodSnapshot()), []);
});

test("REGRESSION assetlinks without android_app namespace or handle_all_urls relation fails", () => {
  const snapshot = goodSnapshot();
  snapshot.partner.pages["/.well-known/assetlinks.json"] = page(
    JSON.stringify([
      {
        relation: ["delegate_permission/common.get_login_creds"],
        target: {
          namespace: "web",
          package_name: "com.burgonomics.partner",
          sha256_cert_fingerprints: [CERT_FINGERPRINT],
        },
      },
    ]),
    { headers: { "content-type": "application/json" } },
  );
  const problems = auditLiveHosting(snapshot);
  assert.ok(problems.some((p) => /target\.namespace is web, expected android_app/.test(p)), problems.join("\n"));
  assert.ok(
    problems.some((p) => /relation does not include delegate_permission\/common\.handle_all_urls/.test(p)),
    problems.join("\n"),
  );
});

// --- Wave 27 R4#3: every assetlinks statement is allowlisted and complete ---

const liveStatement = (
  packageName,
  {
    namespace = "android_app",
    relation = ["delegate_permission/common.handle_all_urls"],
    fingerprints = [CERT_FINGERPRINT],
  } = {},
) => ({
  relation,
  target: { namespace, package_name: packageName, sha256_cert_fingerprints: fingerprints },
});

const assetlinksPage = (entries) =>
  page(JSON.stringify(entries), { headers: { "content-type": "application/json" } });

test("the live snapshot builder serves both assetlinks packages with valid fingerprints", () => {
  const entries = JSON.parse(SHIPPED_ASSETLINKS);
  assert.deepEqual(
    entries.map((entry) => entry.target.package_name).sort(),
    ["com.burgonomics", "com.burgonomics.partner"],
  );
  for (const entry of entries) {
    assert.ok(
      entry.target.sha256_cert_fingerprints.every((fingerprint) => normalizeSha256Fingerprint(fingerprint)),
      `${entry.target.package_name}: invalid fingerprint`,
    );
  }
  assert.equal(normalizeSha256Fingerprint(CERT_FINGERPRINT.replaceAll(":", "")), CERT_FINGERPRINT.replaceAll(":", ""));
  assert.equal(normalizeSha256Fingerprint("AA:BB"), undefined);
  assert.deepEqual(auditLiveHosting(goodSnapshot()), []);
});

test("REGRESSION: a stray assetlinks package fails even when both shipped packages are valid", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/.well-known/assetlinks.json"] = assetlinksPage([
    ...JSON.parse(SHIPPED_ASSETLINKS),
    liveStatement("com.evil.example"),
  ]);
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => /stray assetlinks package com\.evil\.example/.test(p)),
    problems.join("\n"),
  );
});

test("REGRESSION: an allowed package with an empty or malformed fingerprint fails", () => {
  for (const fingerprints of [[], ["AA:BB"], ["zz".repeat(32)]]) {
    const snapshot = goodSnapshot();
    snapshot.customer.pages["/.well-known/assetlinks.json"] = assetlinksPage([
      liveStatement("com.burgonomics", { fingerprints }),
    ]);
    const problems = auditLiveHosting(snapshot);
    assert.ok(
      problems.some((p) => /no well-formed 32-byte SHA-256 certificate fingerprint/.test(p)),
      `${JSON.stringify(fingerprints)}\n${problems.join("\n")}`,
    );
  }
  // A plain 64-hex fingerprint is accepted, like the colon form.
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/.well-known/assetlinks.json"] = assetlinksPage([
    liveStatement("com.burgonomics", { fingerprints: [CUSTOMER_CERT_FINGERPRINT.replaceAll(":", "")] }),
  ]);
  assert.deepEqual(auditLiveHosting(snapshot), []);
});

// --- production Firebase project inside the shipped bundle -----------------

test("eagerScriptAssets follows module scripts and modulepreload only", () => {
  const html = [
    '<script src="/theme-boot.js"></script>',
    '<script type="module" crossorigin src="/assets/index-a.js"></script>',
    '<link rel="modulepreload" href="/assets/env-b.js">',
    '<link rel="stylesheet" href="/assets/index.css">',
    '<link rel="icon" href="/favicon.ico">',
  ].join("");
  assert.deepEqual(eagerScriptAssets(html), ["/assets/index-a.js", "/assets/env-b.js"]);
});

test("projectAssetReferences names only env/firebase/main chunks", () => {
  const body = [
    '"assets/env-Bp9pcZqV.js"',
    '"assets/firebase-BL-vlDVD.js"',
    '"assets/main-AbCdEf12.js"',
    '"assets/vendor-firebase-BamlE-jT.js"',
    '"assets/App-fTyuv9DB.js"',
  ].join(",");
  assert.deepEqual(projectAssetReferences(body), [
    "/assets/env-Bp9pcZqV.js",
    "/assets/firebase-BL-vlDVD.js",
    "/assets/main-AbCdEf12.js",
  ]);
  assert.deepEqual(projectAssetReferences(""), []);
});

test("collectSnapshot follows the HTML entry into its env/firebase chunks", async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    const headers = new Headers();
    if (url.endsWith("/")) {
      headers.set("content-type", "text/html");
      return {
        status: 200,
        headers,
        text: async () => '<!doctype html><script type="module" src="/assets/index-a.js"></script>',
      };
    }
    if (url.endsWith("/assets/index-a.js")) {
      headers.set("content-type", "application/javascript");
      return {
        status: 200,
        headers,
        text: async () => 'import("assets/env-b.js"); import("assets/firebase-c.js");',
      };
    }
    if (url.includes("/assets/")) {
      headers.set("content-type", "application/javascript");
      return { status: 200, headers, text: async () => 'const projectId = "burgonomics-prod";' };
    }
    headers.set("content-type", "application/json");
    return { status: 200, headers, text: async () => "{}" };
  };
  const snapshot = await collectSnapshot({
    customerBase: DEFAULT_CUSTOMER_BASE,
    partnerBase: DEFAULT_PARTNER_BASE,
    fetchImpl,
    attempts: 1,
    delayMs: 0,
  });
  assert.deepEqual(Object.keys(snapshot.customer.bundle.assets).sort(), [
    "/assets/env-b.js",
    "/assets/firebase-c.js",
    "/assets/index-a.js",
  ]);
  assert.ok(requested.includes(`${DEFAULT_CUSTOMER_BASE}/assets/env-b.js`));
  assert.equal(snapshot.customer.bundle.truncated, false);
});

test("REGRESSION: a staging-configured bundle fails even when the host is production", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.bundle.assets["/assets/env-prod.js"] = page(
    'const projectId = "burgonomics-7faa8";',
    { headers: JS_HEADERS },
  );
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some(
      (p) =>
        p.includes("/assets/env-prod.js") &&
        /references the staging Firebase project burgonomics-7faa8/.test(p),
    ),
    problems.join("\n"),
  );
});

test("REGRESSION: a bundle that never names burgonomics-prod fails", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.bundle.assets["/assets/env-prod.js"] = page("const projectId = undefined;", {
    headers: JS_HEADERS,
  });
  snapshot.customer.bundle.assets["/assets/firebase-prod.js"] = page("projectId: undefined", {
    headers: JS_HEADERS,
  });
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) =>
      /no bundle asset names the production Firebase project burgonomics-prod/.test(p),
    ),
    problems.join("\n"),
  );
});

test("REGRESSION: a missing env asset fails (fetch error or SPA shell served instead)", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.bundle.assets["/assets/env-prod.js"] = { error: "HTTP 404" };
  let problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => p.includes("/assets/env-prod.js: unreachable (HTTP 404)")),
    problems.join("\n"),
  );

  // A missing hashed asset falls through the hosting SPA rewrite: 200 + HTML.
  snapshot.customer.bundle.assets["/assets/env-prod.js"] = page(SPA_SHELL_HTML, {
    headers: { "content-type": "text/html" },
  });
  problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => p.includes("/assets/env-prod.js: served HTML/the SPA shell")),
    problems.join("\n"),
  );
});

test("a source map is not scanned as a bundle (no false positive on text)", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.bundle.assets["/assets/env-prod.js.map"] = page(
    JSON.stringify({ sourcesContent: ["const projectId = \"burgonomics-7faa8\";"] }),
    { headers: { "content-type": "application/json" } },
  );
  assert.deepEqual(auditLiveHosting(snapshot), []);
});

test("REGRESSION: a .js asset served with a non-JavaScript content-type is flagged, not scanned as code", () => {
  for (const contentType of ["application/json", "text/plain", ""]) {
    const snapshot = goodSnapshot();
    snapshot.customer.bundle.assets["/assets/env-prod.js"] = page(
      JSON.stringify({ projectId: "burgonomics-prod", other: "burgonomics-7faa8" }),
      { headers: contentType ? { "content-type": contentType } : {} },
    );
    const problems = auditLiveHosting(snapshot);
    assert.ok(
      problems.some(
        (problem) =>
          problem.includes("/assets/env-prod.js") &&
          /content-type is .*expected JavaScript/.test(problem),
      ),
      `${contentType || "(missing)"}: ${problems.join("\n")}`,
    );
  }

  // JSON naming burgonomics-prod must NOT satisfy the production-project check.
  const jsonOnly = goodSnapshot();
  jsonOnly.customer.bundle.assets = {
    "/assets/index-prod.js": page('import "./env-prod.js";', { headers: JS_HEADERS }),
    "/assets/env-prod.js": page('{"projectId":"burgonomics-prod"}', {
      headers: { "content-type": "application/json" },
    }),
  };
  const problems = auditLiveHosting(jsonOnly);
  assert.ok(
    problems.some((problem) => /\/assets\/env-prod\.js: content-type is application\/json/.test(problem)),
    problems.join("\n"),
  );
  assert.ok(
    problems.some((problem) => /no bundle asset names the production Firebase project/.test(problem)),
    problems.join("\n"),
  );
});

test("legitimate JavaScript content types still pass the bundle audit", () => {
  for (const contentType of [
    "application/javascript",
    "text/javascript",
    "application/x-javascript",
    "application/ecmascript",
    "text/ecmascript",
    "application/javascript; charset=utf-8",
  ]) {
    const snapshot = goodSnapshot();
    const headers = { "content-type": contentType };
    snapshot.customer.bundle.assets["/assets/env-prod.js"] = page(
      'const projectId = "burgonomics-prod";',
      { headers },
    );
    snapshot.customer.bundle.assets["/assets/firebase-prod.js"] = page(
      'projectId: "burgonomics-prod"',
      { headers },
    );
    assert.deepEqual(auditLiveHosting(snapshot), [], contentType);
  }
});

test("REGRESSION: an unfetched bundle fails instead of passing by omission", () => {
  const snapshot = goodSnapshot();
  delete snapshot.customer.bundle;
  assert.ok(
    auditLiveHosting(snapshot).some((p) => /JavaScript bundle not fetched/.test(p)),
    "a snapshot without a bundle must fail closed",
  );
});

test("REGRESSION: script-src-elem/attr unsafe-inline is refused even when script-src is strict", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy": `${CUSTOMER_CSP}; script-src-elem 'unsafe-inline'`,
    },
  });
  const problems = auditLiveHosting(snapshot);
  assert.ok(
    problems.some((p) => /script-src-elem still allows 'unsafe-inline'/.test(p)),
    problems.join("\n"),
  );
  const attr = goodSnapshot();
  attr.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy": `${CUSTOMER_CSP}; script-src-attr 'unsafe-eval'`,
    },
  });
  assert.ok(
    auditLiveHosting(attr).some((p) => /script-src-attr still allows 'unsafe-eval'/.test(p)),
  );
});

test("REGRESSION: CSP keyword-sources are matched case-insensitively", () => {
  const uppercaseInline = goodSnapshot();
  uppercaseInline.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy": CUSTOMER_CSP.replace(
        "script-src 'self'",
        "script-src 'self' 'UNSAFE-INLINE'",
      ),
    },
  });
  assert.ok(
    auditLiveHosting(uppercaseInline).some((p) => /script-src still allows 'unsafe-inline'/.test(p)),
  );

  const mixedElem = goodSnapshot();
  mixedElem.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy": `${CUSTOMER_CSP}; script-src-elem 'Unsafe-Inline'`,
    },
  });
  assert.ok(
    auditLiveHosting(mixedElem).some((p) => /script-src-elem still allows 'unsafe-inline'/.test(p)),
  );

  const uppercaseAttr = goodSnapshot();
  uppercaseAttr.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy": `${CUSTOMER_CSP}; script-src-attr 'UNSAFE-EVAL'`,
    },
  });
  const attrProblems = auditLiveHosting(uppercaseAttr);
  assert.ok(attrProblems.some((p) => /script-src-attr still allows 'unsafe-eval'/.test(p)));
  assert.ok(attrProblems.some((p) => /still allows 'unsafe-eval' anywhere/.test(p)));
});

test("REGRESSION: CSP with neither script-src nor default-src fails closed", () => {
  const snapshot = goodSnapshot();
  snapshot.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy":
        "style-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'self'",
    },
  });
  assert.ok(
    auditLiveHosting(snapshot).some((p) => /neither script-src nor default-src/.test(p)),
  );

  const uppercase = goodSnapshot();
  uppercase.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy": "SCRIPT-SRC 'self' 'UNSAFE-INLINE'; frame-ancestors 'self'; object-src 'none'",
    },
  });
  assert.ok(
    auditLiveHosting(uppercase).some((p) => /script-src still allows 'unsafe-inline'/.test(p)),
  );

  const defaultOnly = goodSnapshot();
  defaultOnly.customer.pages["/"] = page(HOME_HTML, {
    headers: {
      "content-security-policy":
        "DEFAULT-SRC 'self' 'Unsafe-Inline'; frame-ancestors 'self'; object-src 'none'",
    },
  });
  assert.ok(
    auditLiveHosting(defaultOnly).some((p) => /script-src still allows 'unsafe-inline'/.test(p)),
  );
});

test("main-entry guard survives symlink/case spellings", () => {
  assert.equal(isMainEntry("/repo/scripts/verify-live-hosting.mjs"), true);
  assert.equal(isMainEntry("C:\\USERS\\DELL\\BURGONOMICS\\SCRIPTS\\VERIFY-LIVE-HOSTING.MJS"), true);
  assert.equal(isMainEntry("/private/tmp/link/verify-live-hosting.mjs"), true);
  assert.equal(isMainEntry("/repo/scripts/other.mjs"), false);
  assert.equal(isMainEntry(undefined), false);
});
