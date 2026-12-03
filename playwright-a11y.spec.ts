/**
 * Accessibility gate for the Burgonomics production web builds.
 *
 * Served artefacts (see playwright.config.ts):
 *   customer -> burgonomics-foundation-core/dist  (index.html at root, mounts #app)
 *   partner  -> burgonomics-partner/dist          (index.html at root, mounts #root)
 *
 * Scope: the routes a visitor reaches with no credentials — the market-visible
 * surfaces. Signed-in screens are deliberately out of scope: this suite does not
 * fake an authenticated session.
 *
 * Route coverage is taken from the routers themselves, not from a hand-kept list:
 *   customer -> src/routeTree.gen.ts (TanStack, every `createFileRoute` path)
 *   partner  -> src/App.tsx (`<Route>` entries outside <ProtectedRoute>)
 *
 * Deliberately not scanned, with the reason:
 *   customer /splash, /home -> no stored outlet, both hand off to /stores, which
 *                              this table already scans directly. Scanning the
 *                              bounce measures the same screen twice.
 *   customer /checkout, /payment, /cart-with-items, /orders*,
 *            /profile/*, /addresses/create, /order-confirmation/$orderId,
 *            /auth/otp -> need an authenticated session, a populated basket or a
 *                          real order id. Faking that state is out of scope here.
 *   customer /menu/product/$productId -> needs a product id from a live outlet
 *                                       catalog, so there is no addressable URL
 *                                       without data.
 *   partner  /admin/*, /dashboard, /kds, ... -> behind <ProtectedRoute>.
 *
 * Every scanned route must also paint visible text before axe runs: a route
 * that renders an empty document would otherwise pass with zero violations.
 *
 * Gate policy, in the order it matters:
 *   critical + serious -> FAIL. These are the barriers: content hidden by
 *                         contrast, a control with no accessible name, an image
 *                         with no alternative text.
 *   moderate + minor   -> reported, never failed. They are real findings, but a
 *                         gate that fails on a duplicate landmark id is a gate
 *                         people switch off.
 *
 * Every failure carries the rule id, the help text, the help URL and the
 * affected selectors, so the report is actionable without re-running anything.
 *
 * Raw axe output for every route is written to test-results/a11y-reports/ and
 * attached to the Playwright report as JSON.
 *
 * Run: npx playwright test playwright-a11y.spec.ts --reporter=line
 *  or: npm run test:a11y
 *
 * Note: Playwright skips directories whose name starts with a dot when it walks
 * testDir, so a checkout under `.swarm-worktrees/` finds 0 tests. Run from the
 * main checkout (or from a junction to it) — this affects
 * playwright-webview-tests.spec.ts identically.
 */

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { AxeResults, Result } from 'axe-core';
import { writeA11yReport } from './scripts/a11y-report.cjs';

const CUSTOMER_ORIGIN = 'http://localhost:5173';
const PARTNER_ORIGIN = 'http://localhost:5174';

/**
 * WCAG 2.2 AA is the target the apps claim, so the tags cover all of it: 2.0
 * A/AA, 2.1 A/AA and the 2.2 AA additions (target size, focus not obscured,
 * dragging movements, redundant entry).
 */
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** Impacts that block a person, as opposed to ones that annoy them. */
const BLOCKING_IMPACTS = new Set(['critical', 'serious']);

interface RouteCase {
  /** Report-safe slug; also the JSON report filename. */
  slug: string;
  /** Human label used in the test title. */
  label: string;
  origin: string;
  route: string;
  /** Element id of the React mount node, used as the "app booted" signal. */
  rootId: string;
  /**
   * Where this route hands off once it renders. `/` and `/menu` are both entry
   * points into the store picker when no outlet is stored; scanning the
   * transient splash would scan a screen no visitor stays on.
   */
  settlesAt?: string;
  /** Selector that only exists once the final screen has painted. */
  readySelector?: string;
}

const STORE_PICKER_READY = 'input[aria-label="Search stores"]';

const ROUTES: RouteCase[] = [
  {
    slug: 'customer-root',
    label: 'customer / (splash, handing off to the store picker)',
    origin: CUSTOMER_ORIGIN,
    route: '/',
    rootId: 'app',
    settlesAt: '/stores',
    readySelector: STORE_PICKER_READY,
  },
  {
    slug: 'customer-menu',
    label: 'customer /menu (deep link into the store picker)',
    origin: CUSTOMER_ORIGIN,
    route: '/menu',
    rootId: 'app',
    settlesAt: '/stores',
    readySelector: STORE_PICKER_READY,
  },
  {
    // The landing screen `/` hands off to; scanned directly so the picker is
    // measured on its own, not only as a redirect target.
    slug: 'customer-stores',
    label: 'customer /stores (store picker)',
    origin: CUSTOMER_ORIGIN,
    route: '/stores',
    rootId: 'app',
    readySelector: STORE_PICKER_READY,
  },
  {
    slug: 'customer-search',
    label: 'customer /search',
    origin: CUSTOMER_ORIGIN,
    route: '/search',
    rootId: 'app',
  },
  { slug: 'customer-cart', label: 'customer /cart', origin: CUSTOMER_ORIGIN, route: '/cart', rootId: 'app' },
  {
    slug: 'customer-offers',
    label: 'customer /offers',
    origin: CUSTOMER_ORIGIN,
    route: '/offers',
    rootId: 'app',
  },
  {
    slug: 'customer-support',
    label: 'customer /support',
    origin: CUSTOMER_ORIGIN,
    route: '/support',
    rootId: 'app',
  },
  {
    slug: 'customer-about',
    label: 'customer /about',
    origin: CUSTOMER_ORIGIN,
    route: '/about',
    rootId: 'app',
  },
  {
    slug: 'customer-terms',
    label: 'customer /terms',
    origin: CUSTOMER_ORIGIN,
    route: '/terms',
    rootId: 'app',
  },
  {
    slug: 'customer-privacy',
    label: 'customer /privacy',
    origin: CUSTOMER_ORIGIN,
    route: '/privacy',
    rootId: 'app',
  },
  {
    slug: 'customer-refund-policy',
    label: 'customer /refund-policy',
    origin: CUSTOMER_ORIGIN,
    route: '/refund-policy',
    rootId: 'app',
  },
  {
    slug: 'customer-grievance',
    label: 'customer /grievance',
    origin: CUSTOMER_ORIGIN,
    route: '/grievance',
    rootId: 'app',
  },
  {
    // URL-reachable state screens: static markup, no session, no data.
    slug: 'customer-maintenance',
    label: 'customer /maintenance',
    origin: CUSTOMER_ORIGIN,
    route: '/maintenance',
    rootId: 'app',
  },
  {
    slug: 'customer-force-update',
    label: 'customer /force-update',
    origin: CUSTOMER_ORIGIN,
    route: '/force-update',
    rootId: 'app',
  },
  {
    slug: 'customer-auth-login',
    label: 'customer /auth/login',
    origin: CUSTOMER_ORIGIN,
    route: '/auth/login',
    rootId: 'app',
  },
  {
    slug: 'partner-login',
    label: 'partner /login',
    origin: PARTNER_ORIGIN,
    route: '/login',
    rootId: 'root',
  },
  {
    // The other two partner routes outside <ProtectedRoute>: plain legal/help
    // pages, safe to open with no session.
    slug: 'partner-privacy',
    label: 'partner /privacy',
    origin: PARTNER_ORIGIN,
    route: '/privacy',
    rootId: 'root',
  },
  {
    slug: 'partner-support',
    label: 'partner /support',
    origin: PARTNER_ORIGIN,
    route: '/support',
    rootId: 'root',
  },
];

/**
 * Waits until React has committed inside the app's mount node. A 200 with an
 * empty #app/#root is a broken bundle, and scanning a blank page would report
 * "no violations" for a page that never rendered.
 */
async function waitForMountedApp(page: Page, rootId: string, timeoutMs = 30_000): Promise<void> {
  await page.waitForFunction(
    (id) => {
      const root = document.getElementById(id);
      return Boolean(root && root.children.length > 0);
    },
    rootId,
    { timeout: timeoutMs },
  );
}

/**
 * Waits for a route's client-side handoff (splash / deep link -> store picker).
 *
 * A timeout here is not an accessibility finding, so it does not fail the test;
 * it is logged and the landed URL is recorded in the report, which keeps the
 * scan honest about which screen it actually measured.
 */
async function waitForHandoff(page: Page, pathname: string, timeoutMs = 15_000): Promise<void> {
  try {
    await page.waitForURL((url) => url.pathname === pathname, { timeout: timeoutMs });
  } catch {
    console.log(`[a11y] route did not hand off to ${pathname}; scanning ${page.url()} instead`);
  }
}

/**
 * Axe measures what is painted. Scanning mid-transition reports a screen the
 * visitor never sees — and, worse, reports it as clean.
 */
async function waitForPaint(page: Page, readySelector?: string): Promise<void> {
  if (readySelector) {
    await page.waitForSelector(readySelector, { state: 'visible', timeout: 20_000 });
  }
  // Contrast is computed against the resolved font: scanning before the webfont
  // settles reports fallback-metric noise that is not a real finding.
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Settle aid, not an assertion: a live app may hold a socket open forever, and
  // that is not an accessibility defect.
  await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
}

function formatViolation(violation: Result): string {
  const targets = violation.nodes
    .map((node) => `      - ${node.target.join(' >> ') || '(document)'}`)
    .join('\n');
  return [
    `  [${violation.impact ?? 'unknown'}] ${violation.id}: ${violation.help}`,
    `    ${violation.helpUrl}`,
    targets,
  ].join('\n');
}

function describeViolations(title: string, violations: Result[]): string {
  return [title, ...violations.map(formatViolation)].join('\n');
}

function buildScanner(page: Page): AxeBuilder {
  // No exclusions, by design. A node-scoped exclusion hides one element from
  // every rule, which is how a real defect — the store picker's label-in-name
  // failure — survived a green a11y run. Fix the markup and rebuild the dist
  // instead; if a route cannot pass without hiding an element, that is the
  // finding.
  return new AxeBuilder({ page }).withTags(AXE_TAGS);
}

/**
 * Persists the raw axe result next to the run's other artefacts and attaches it
 * to the Playwright report, so a passing test still leaves evidence behind.
 */
async function recordReport(
  testInfo: TestInfo,
  route: RouteCase,
  payload: unknown,
): Promise<string> {
  const json = JSON.stringify(payload, null, 2);
  const file = writeA11yReport(testInfo.config.rootDir, route.slug, payload);
  await testInfo.attach(`axe-${route.slug}.json`, { body: json, contentType: 'application/json' });
  return file;
}

function countByImpact(violations: AxeResults['violations'], impact: string): number {
  return violations.filter((violation) => violation.impact === impact).length;
}

test.describe('Accessibility (axe, WCAG 2.2 AA)', () => {
  for (const route of ROUTES) {
    test(`${route.label}: no critical or serious axe violations`, async ({ page }, testInfo) => {
      const requestedUrl = new URL(route.route, route.origin).toString();
      await page.goto(requestedUrl, { waitUntil: 'load' });
      await waitForMountedApp(page, route.rootId);
      if (route.settlesAt) await waitForHandoff(page, route.settlesAt);
      await waitForPaint(page, route.readySelector);

      // A route that painted nothing scans clean, and "no violations" would then
      // mean "no page". Every scanned route must have visible text on it.
      const visibleText = await page.evaluate(() => (document.body.innerText ?? '').trim());
      expect(
        visibleText.length,
        `[a11y] ${route.label} at ${page.url()} rendered no visible text — nothing was scanned`,
      ).toBeGreaterThan(0);

      const results = await buildScanner(page).analyze();

      const blocking = results.violations.filter((violation) =>
        BLOCKING_IMPACTS.has(violation.impact ?? ''),
      );
      const advisory = results.violations.filter(
        (violation) => !BLOCKING_IMPACTS.has(violation.impact ?? ''),
      );

      const reportFile = await recordReport(testInfo, route, {
        requestedUrl,
        landedUrl: page.url(),
        tags: AXE_TAGS,
        scannedAt: new Date().toISOString(),
        counts: {
          critical: countByImpact(results.violations, 'critical'),
          serious: countByImpact(results.violations, 'serious'),
          moderate: countByImpact(results.violations, 'moderate'),
          minor: countByImpact(results.violations, 'minor'),
          incomplete: results.incomplete.length,
        },
        /**
         * Axe could not decide these either way (typically contrast over a
         * gradient or an image). Recording the rule ids keeps "0 violations"
         * from reading as "fully checked".
         */
        incompleteRules: results.incomplete.map((result) => ({
          id: result.id,
          impact: result.impact,
          help: result.help,
          nodes: result.nodes.length,
        })),
        blocking,
        advisory,
        raw: results.violations,
      });
      testInfo.annotations.push({ type: 'a11y-report', description: reportFile });

      if (advisory.length > 0) {
        // Not a failure, never silent: moderate/minor findings are the backlog,
        // and the annotation keeps them visible in the run output.
        testInfo.annotations.push({
          type: 'a11y-advisory',
          description: `${advisory.length} moderate/minor: ${advisory
            .map((violation) => violation.id)
            .join(', ')}`,
        });
        console.log(describeViolations(`[a11y] ${route.label} — advisory (non-blocking):`, advisory));
      }

      expect(
        blocking,
        blocking.length === 0
          ? ''
          : describeViolations(
              `[a11y] ${route.label} at ${page.url()} — ` +
                `${blocking.length} critical/serious violation(s):`,
              blocking,
            ),
      ).toEqual([]);
    });
  }
});
