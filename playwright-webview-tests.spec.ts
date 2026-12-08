/**
 * Playwright suite for the Burgonomics production web builds.
 *
 * Served artefacts (see playwright.config.ts):
 *   customer -> burgonomics-foundation-core/dist  (index.html at root, mounts #app)
 *   partner  -> burgonomics-partner/dist          (index.html at root, mounts #root)
 *
 * What this suite can honestly assert without credentials or a live backend:
 *   - the bundle boots and paints branded chrome with no first-load crash
 *   - client-side routing invariants (deep links, guards, the no-store funnel)
 *   - real markup contracts (fields, titles, controls) and that a gate's CTA
 *     actually navigates
 * It deliberately does NOT fake a signed-in or backend-backed happy path.
 *
 * Run: npx playwright test playwright-webview-tests.spec.ts
 */

import { test as base, expect, type Page } from '@playwright/test';
import {
  SPEC_ROUTES,
  findUndefinedRoutes,
  loadRouteManifests,
} from './scripts/e2e-route-contract.cjs';

const CUSTOMER_ORIGIN = 'http://localhost:5173';
const PARTNER_ORIGIN = 'http://localhost:5174';

/**
 * Console noise that is environmental, never an application defect. Keep this
 * list short and literal: a missing bundle chunk or a 404 on our own assets must
 * still fail.
 */
const IGNORED_CONSOLE_TEXT = ['favicon', 'manifest', 'Extension'];

interface RuntimeErrors {
  consoleErrors: string[];
  pageErrors: string[];
}

/**
 * Collects runtime errors from the very first byte.
 *
 * `auto: true` makes this fixture set up before any beforeEach hook runs, which
 * is the point: the previous suite attached its console listener after the
 * initial load, so it could only ever observe errors the test itself caused.
 */
const test = base.extend<{ runtime: RuntimeErrors }>({
  runtime: [
    async ({ page }, use) => {
      const errors: RuntimeErrors = { consoleErrors: [], pageErrors: [] };
      page.on('console', (message) => {
        if (message.type() === 'error') errors.consoleErrors.push(message.text());
      });
      page.on('pageerror', (error) => errors.pageErrors.push(error.message ?? String(error)));
      await use(errors);
    },
    { auto: true },
  ],
});

function customerUrl(route: string): string {
  return new URL(route, CUSTOMER_ORIGIN).toString();
}

function partnerUrl(route: string): string {
  return new URL(route, PARTNER_ORIGIN).toString();
}

/**
 * Waits until React has committed inside the app's mount node. A 200 with an
 * empty #app is a broken bundle, so this is the real "the app booted" signal.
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

function expectNoRuntimeErrors(runtime: RuntimeErrors): void {
  const consoleErrors = runtime.consoleErrors.filter(
    (text) => !IGNORED_CONSOLE_TEXT.some((ignored) => text.includes(ignored)),
  );
  expect(runtime.pageErrors, 'uncaught exceptions during first load').toEqual([]);
  expect(consoleErrors, 'console errors during first load').toEqual([]);
}

/* ================================================================== */
/*  Spec hygiene                                                      */
/* ================================================================== */

test.describe('Spec hygiene', () => {
  test('every route this spec visits exists in the app route tables', async ({}, testInfo) => {
    // Cheap static check instead of another dead runtime test: the routes below
    // are the only ones this file may navigate to (SPEC_ROUTES), and each one
    // must be registered in routeTree.gen.ts / App.tsx / AdminRoutes.tsx.
    const manifests = loadRouteManifests(testInfo.config.rootDir);
    expect(findUndefinedRoutes(manifests), 'dead routes referenced by this spec').toEqual([]);
  });
});

/* ================================================================== */
/*  Customer app                                                      */
/* ================================================================== */

test.describe('Burgonomics customer app (production build)', () => {
  test('boots the bundle and paints branded chrome with no runtime errors', async ({
    page,
    runtime,
  }) => {
    await page.goto(customerUrl(SPEC_ROUTES.customer.splash), { waitUntil: 'load' });
    await waitForMountedApp(page, 'app');

    // A blank #app or an error boundary still yields a loaded document; the
    // brand wordmark does not.
    await expect(page.getByText(/BURGONOMICS/i).first()).toBeVisible({ timeout: 15_000 });

    expectNoRuntimeErrors(runtime);
  });

  test('a visitor with no stored outlet is funnelled to an actionable store picker', async ({
    page,
    runtime,
  }) => {
    await page.goto(customerUrl(SPEC_ROUTES.customer.splash), { waitUntil: 'load' });
    await waitForMountedApp(page, 'app');

    // '/' is the branded splash, which hands off to /home; with no persisted
    // outlet /home must redirect to Store Selection rather than render a menu
    // it cannot price. A stuck splash or a blank /home fails here.
    await page.waitForURL(
      (url) => url.pathname === SPEC_ROUTES.customer.stores,
      { timeout: 25_000 },
    );

    await expect(page.getByLabel('Search stores')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel('Refresh stores')).toBeVisible();
    // WCAG 2.5.3: the accessible name must start with the visible label, so a
    // voice-control user who says "Nearby" hits this button. Matching only the
    // aria-label tail would pass for the old name that broke exactly that.
    await expect(
      page.getByRole('button', { name: /^Nearby, use my current location$/i }),
    ).toBeVisible();

    expectNoRuntimeErrors(runtime);
  });

  test('phone sign-in asks for a mobile number', async ({ page }) => {
    await page.goto(customerUrl(SPEC_ROUTES.customer.login), { waitUntil: 'load' });
    await waitForMountedApp(page, 'app');

    const phoneInput = page.getByLabel('Mobile number, 10 digits');
    await expect(phoneInput).toBeVisible({ timeout: 15_000 });
    await expect(phoneInput).toHaveAttribute('type', 'tel');
    // `exact` matters: the cookie notice also renders an "Accept & Continue".
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
  });

  test('menu deep link without an outlet lands on the usable store picker', async ({ page }) => {
    // /menu is an App Link target, so it can be opened with no persisted
    // outlet. menu.index.tsx redirects to Store Selection in that case rather
    // than rendering a menu it cannot price (or a blank screen).
    await page.goto(customerUrl(SPEC_ROUTES.customer.menu), { waitUntil: 'load' });
    await waitForMountedApp(page, 'app');

    await page.waitForURL((url) => url.pathname === SPEC_ROUTES.customer.stores, {
      timeout: 20_000,
    });
    await expect(page.getByLabel('Search stores')).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByRole('button', { name: /^Nearby, use my current location$/i }),
    ).toBeVisible();
  });

  test('cart renders a real empty state with a way out, or a basket with items', async ({
    page,
  }) => {
    await page.goto(customerUrl(SPEC_ROUTES.customer.cart), { waitUntil: 'load' });
    await waitForMountedApp(page, 'app');

    // App shell chrome: the cart lives inside the tabbed shell, not on a bare
    // document. Missing chrome means the layout failed to mount.
    await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText('Your cart', { exact: true })).toBeVisible();

    const emptyState = page.getByText(/your burger box is empty/i);
    const firstItem = page.getByLabel(/quantity/i).first();

    // Exactly one of two truthful surfaces may appear; a spinner that never
    // resolves or an unhandled route fails both.
    await expect(emptyState.or(firstItem)).toBeVisible({ timeout: 20_000 });

    if (await emptyState.isVisible()) {
      // The shipped CTA reads "See the menu". Assert by role AND a name that
      // matches the real copy, then keep the route invariant: an attractive
      // button pointing anywhere but /menu is still a broken escape hatch.
      await expect(page.getByRole('link', { name: /see the menu/i })).toHaveAttribute(
        'href',
        SPEC_ROUTES.customer.menu,
      );
    } else {
      await expect(firstItem).toBeVisible();
      await expect(page.getByText(/estimated total/i)).toBeVisible();
    }

    // The failure branch must not be what satisfies this test: "couldn't load
    // your cart" is a defect, not an empty cart.
    await expect(page.getByText(/couldn't load your cart/i)).toHaveCount(0);
  });
});

/* ================================================================== */
/*  Partner app                                                       */
/* ================================================================== */

test.describe('Burgonomics partner app (production build)', () => {
  test('boots the bundle and lands an unauthenticated visitor on sign-in', async ({
    page,
    runtime,
  }) => {
    await page.goto(partnerUrl(SPEC_ROUTES.partner.root), { waitUntil: 'load' });
    await waitForMountedApp(page, 'root');

    // '/' has no screen of its own: it redirects to /dashboard, whose guard
    // bounces an unauthenticated operator to /login.
    await expect
      .poll(() => new URL(page.url()).pathname, { timeout: 20_000 })
      .toBe(SPEC_ROUTES.partner.login);
    // The shipped login labels the field "Email": match that label exactly
    // rather than an older "Operator Email" name, but keep it a real label
    // assertion so an unlabelled input cannot satisfy the gate.
    await expect(page.getByLabel('Email', { exact: true })).toBeVisible({
      timeout: 15_000,
    });

    expectNoRuntimeErrors(runtime);
  });

  test('sign-in form has a title, an email field, a password field and a decoded logo', async ({
    page,
  }) => {
    await page.goto(partnerUrl(SPEC_ROUTES.partner.login), { waitUntil: 'load' });
    await waitForMountedApp(page, 'root');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Burgonomics Partner/);

    const email = page.getByLabel('Email', { exact: true });
    const password = page.getByLabel('Password', { exact: true });
    const submit = page.getByRole('button', { name: 'Sign in', exact: true });
    await expect(email).toBeVisible();
    await expect(email).toHaveAttribute('type', 'email');
    await expect(password).toBeVisible();
    await expect(password).toHaveAttribute('type', 'password');
    // A credentials form without a submit control is not a usable sign-in.
    await expect(submit).toBeVisible();

    // The brand mark is an <img>; "visible" alone also passes on a broken src,
    // so require the bitmap to have decoded.
    const logo = page.getByRole('img', { name: 'Burgonomics mascot' });
    await expect(logo).toBeVisible();
    await expect(logo).toHaveJSProperty('complete', true);
    expect(await logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  });

  test('the legacy /admin/login deep link lands on the single sign-in form', async ({ page }) => {
    await page.goto(partnerUrl(SPEC_ROUTES.partner.legacyAdminLogin), { waitUntil: 'load' });
    await waitForMountedApp(page, 'root');

    // The standalone admin login screen was deleted; the path survives only as
    // a redirect. Compare the full pathname, not /login as a suffix: a lingering
    // /admin/login also ends in "/login" and would satisfy a loose match.
    await expect
      .poll(() => new URL(page.url()).pathname, { timeout: 20_000 })
      .toBe(SPEC_ROUTES.partner.login);

    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Burgonomics Partner/);
    await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  });

  test('an unauthenticated /admin visit redirects to a usable sign-in form', async ({ page }) => {
    await page.goto(partnerUrl(SPEC_ROUTES.partner.admin), { waitUntil: 'load' });
    await waitForMountedApp(page, 'root');

    await expect
      .poll(() => new URL(page.url()).pathname, { timeout: 20_000 })
      .toBe(SPEC_ROUTES.partner.login);

    // A redirect alone is not enough: the destination must actually render the
    // credentials form, not an empty frame.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Burgonomics Partner/);
    await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  });
});
