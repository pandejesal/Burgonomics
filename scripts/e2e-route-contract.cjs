/**
 * Route contract for the Playwright webview suite (playwright-webview-tests.spec.ts).
 *
 * The two apps are separate repositories; this monorepo only serves their built
 * artefacts, so the suite cannot import their routers. It navigates by URL, and
 * every URL it is allowed to visit is declared here once.
 *
 * Why a static check exists at all: the old suite asserted a "/admin/login"
 * screen that had been deleted, and it still passed, because the assertion was
 * loose enough to be satisfied by whatever the fallback happened to render. A
 * runtime assertion cannot catch a dead route when any page satisfies it. The
 * route table can.
 *
 * What it does NOT prove: it reads route declarations, not rendered content,
 * so it says "this URL is a registered route", never "this URL renders the
 * screen you expect". The behavioural tests cover that half.
 *
 * CLI (from the repo root that contains both apps):
 *   node scripts/e2e-route-contract.cjs [rootDir]
 * Exits 1 and names every dead route.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

/** Every route the webview suite navigates to. Single source of truth. */
const SPEC_ROUTES = {
  customer: {
    splash: "/",
    login: "/auth/login",
    menu: "/menu",
    stores: "/stores",
    cart: "/cart",
  },
  partner: {
    root: "/",
    login: "/login",
    admin: "/admin",
    legacyAdminLogin: "/admin/login",
  },
};

/** Route tables that define what each app actually serves. */
const SOURCES = {
  customer: ["burgonomics-foundation-core/src/routeTree.gen.ts"],
  partner: [
    "burgonomics-partner/src/App.tsx",
    "burgonomics-partner/src/pages/admin/AdminRoutes.tsx",
  ],
};

function normalizePath(value) {
  const trimmed = String(value).trim().replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Turns one declared route into an anchored matcher. TanStack writes dynamic
 * segments as `$productId`, React Router as `:id`; both match exactly one
 * segment. Literal segments must match literally, so `/menu` and `/menus`
 * cannot collapse into each other.
 */
function declarationToRegExp(declaration) {
  const segments = normalizePath(declaration).split("/").filter(Boolean);
  if (segments.length === 0) return /^\/$/;
  const pattern = segments
    .map((segment) =>
      segment.startsWith("$") || segment.startsWith(":") ? "[^/]+" : escapeRegExp(segment),
    )
    .join("/");
  return new RegExp(`^/${pattern}$`);
}

function isDeclared(route, declarations) {
  const normalized = normalizePath(route);
  return declarations.some((declaration) => declarationToRegExp(declaration).test(normalized));
}

/** TanStack file-route tree: every `path: '/x'` is already absolute + full. */
function tanstackDeclarations(source) {
  return [...source.matchAll(/\bpath:\s*'([^']*)'/g)].map((match) => normalizePath(match[1]));
}

/** React Router `<Route path="...">` attribute values, in file order. */
function reactRouterPathAttributes(source) {
  return [...source.matchAll(/<Route\b[^>]*?\spath="([^"]*)"/g)].map((match) => match[1]);
}

/**
 * Absolute declarations from the partner shell.
 *  - `path="*"` is the shell's catch-all: it declares the root only.
 *  - `path="/admin/*"` mounts the portal at `/admin`; the portal's own children
 *    are declared in AdminRoutes.tsx, so this must NOT be read as "anything
 *    under /admin exists".
 */
function absoluteDeclarations(source) {
  const declared = [];
  for (const raw of reactRouterPathAttributes(source)) {
    if (raw === "*") {
      declared.push("/");
    } else if (raw.endsWith("/*")) {
      declared.push(normalizePath(raw.slice(0, -2)));
    } else {
      declared.push(normalizePath(raw));
    }
  }
  return declared;
}

/**
 * AdminRoutes.tsx declares paths relative to its `/admin` mount point.
 *
 * Limitation: this scan is flat, so a route that only exists inside a nested
 * `<Route path="system">` group (`system/logs`) is recorded as `/admin/logs`.
 * That can accept a route that does not exist; it can never reject one that
 * does. The suite only visits `/admin` and `/admin/login`, both declared
 * directly.
 */
function adminDeclarations(source) {
  const declared = [];
  if (/<Route\b[^>]*?\bindex\b/.test(source)) declared.push("/admin");
  for (const raw of reactRouterPathAttributes(source)) {
    // The portal's own `path="*"` is a redirect to /admin, not a screen.
    if (raw === "*" || raw === "") continue;
    declared.push(normalizePath(`/admin/${raw}`));
  }
  return declared;
}

/**
 * Reads and parses both apps' route tables.
 * Throws with an actionable message when the app sources are not checked out —
 * a guard that silently skips is the failure mode this whole file exists to
 * avoid.
 */
function loadRouteManifests(rootDir) {
  const root = rootDir ? path.resolve(rootDir) : process.cwd();
  const read = (relativePath) => {
    const filePath = path.join(root, relativePath);
    if (!fs.existsSync(filePath)) {
      throw new Error(
        `[e2e-route-contract] missing app source: ${filePath}\n` +
          "burgonomics-foundation-core/ and burgonomics-partner/ are separate repositories " +
          "(gitignored here). Run the webview suite from a checkout that has both next to " +
          "this package.",
      );
    }
    return fs.readFileSync(filePath, "utf8");
  };

  return {
    customer: [...new Set(tanstackDeclarations(read(SOURCES.customer[0])))],
    partner: [
      ...new Set([
        ...absoluteDeclarations(read(SOURCES.partner[0])),
        ...adminDeclarations(read(SOURCES.partner[1])),
      ]),
    ],
  };
}

/** Returns one entry per spec route with no registered declaration. */
function findUndefinedRoutes(manifests) {
  const violations = [];
  for (const app of Object.keys(SPEC_ROUTES)) {
    const declarations = manifests[app];
    if (!Array.isArray(declarations) || declarations.length === 0) {
      throw new Error(`[e2e-route-contract] no route declarations parsed for "${app}"`);
    }
    for (const [name, route] of Object.entries(SPEC_ROUTES[app])) {
      if (!isDeclared(route, declarations)) violations.push({ app, name, route });
    }
  }
  return violations;
}

function main() {
  const manifests = loadRouteManifests(process.argv[2]);
  for (const app of Object.keys(SPEC_ROUTES)) {
    console.log(`[e2e-route-contract] ${app}: ${manifests[app].length} declared routes`);
  }
  const violations = findUndefinedRoutes(manifests);
  if (violations.length > 0) {
    console.error("\n[e2e-route-contract] DEAD ROUTE(S) referenced by the webview spec:");
    for (const violation of violations) {
      console.error(`  ${violation.app}.${violation.name} -> ${violation.route}`);
    }
    process.exit(1);
  }
  console.log("[e2e-route-contract] every spec route exists in the app route tables");
}

if (require.main === module) main();

module.exports = {
  SPEC_ROUTES,
  SOURCES,
  loadRouteManifests,
  findUndefinedRoutes,
  isDeclared,
  normalizePath,
};
