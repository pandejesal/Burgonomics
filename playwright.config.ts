import { defineConfig, devices } from '@playwright/test';

/**
 * Serves the two production web builds for playwright-webview-tests.spec.ts.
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
 * discovery to the copy in this checkout.
 */
export default defineConfig({
  testDir: '.',
  testMatch: ['playwright-webview-tests.spec.ts', 'playwright-a11y.spec.ts'],
  testIgnore: [
    '**/node_modules/**',
    '**/.swarm-worktrees/**',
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
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'node scripts/e2e-serve.mjs burgonomics-foundation-core/dist 5173',
      url: 'http://localhost:5173',
      reuseExistingServer: !process.env.CI,
      timeout: 15_000,
    },
    {
      command: 'node scripts/e2e-serve.mjs burgonomics-partner/dist 5174',
      url: 'http://localhost:5174',
      reuseExistingServer: !process.env.CI,
      timeout: 15_000,
    },
  ],
});
