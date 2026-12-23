import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/**
 * Serves the two web bundles built by web-e2e.yml with `--mode staging` (NOT a
 * production release build; the workflow header says staging).
 *
 * Each served directory is the vite `build.outDir` of that app, verified
 * against the app's own config:
 *   burgonomics-foundation-core/vite.config.ts  -> dist/       (#app, index.html at root)
 *   burgonomics-partner/vite.config.ts          -> dist/       (#root, index.html at root)
 *
 * The customer app's Capacitor build (vite.mobile.config.ts -> dist/mobile) is a
 * different artefact for `npx cap sync`; the webview suite tests the web build,
 * so serving dist/mobile was serving a directory that never exists.
 *
 * scripts/e2e-serve.mjs refuses to start unless that directory and its
 * index.html are present, so a wrong path fails in milliseconds with a named
 * cause instead of timing out on 404s.
 *
 * testDir is the repo root, so without testIgnore every copy of the spec in the
 * tree is collected: the swarm worktrees carry their own checkout of this file
 * (one per worktree, at various revisions), which inflated a 10-test suite into
 * 229 tests running stale code against the current builds. testIgnore pins
 * discovery to the copy in this checkout. That ignore pattern is scoped to
 * worktrees nested under this checkout, so running from a worktree does not
 * ignore the worktree's own spec files.
 *
 * Both spec files currently contain customer and partner tests side by side.
 * The two projects below own one origin each and filter by the app name in the
 * test title, so no partner test is ever run against the customer baseURL.
 *
 * `globalSetup` refuses to start against a dist/ older than its src/. Reuse of
 * a server bound to 5173/5174 is opt-in via PW_REUSE=1; by default this run
 * always starts the two static servers itself.
 */
const nestedWorktrees = path.resolve(__dirname, '.swarm-worktrees');
const nestedWorktreePattern = new RegExp(
  `${nestedWorktrees.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`,
);

const customerTests = /Burgonomics customer app|customer \//;
const partnerTests = /Burgonomics partner app|partner \//;
const sharedTests = /Spec hygiene/;

export default defineConfig({
  testDir: '.',
  testMatch: ['playwright-webview-tests.spec.ts', 'playwright-a11y.spec.ts'],
  testIgnore: [
    '**/node_modules/**',
    nestedWorktreePattern,
    '**/_archive/**',
    '**/.session-evidence/**',
    '**/dist/**',
    '**/stages/**',
  ],
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  timeout: 60_000,
  globalSetup: './playwright.global-setup.ts',
  use: {
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'customer',
      use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:5173' },
      grep: [customerTests, sharedTests],
      grepInvert: partnerTests,
    },
    {
      name: 'partner',
      use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:5174' },
      grep: partnerTests,
      grepInvert: [customerTests, sharedTests],
    },
  ],
  webServer: [
    {
      command: 'node scripts/e2e-serve.mjs burgonomics-foundation-core/dist 5173',
      url: 'http://localhost:5173',
      reuseExistingServer: process.env.PW_REUSE === '1',
      timeout: 15_000,
    },
    {
      command: 'node scripts/e2e-serve.mjs burgonomics-partner/dist 5174',
      url: 'http://localhost:5174',
      reuseExistingServer: process.env.PW_REUSE === '1',
      timeout: 15_000,
    },
  ],
});
