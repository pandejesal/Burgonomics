import { defineConfig } from "vitest/config";
import path from "path";

// B6-S1: ops tooling moved out of the deploy path (scripts/backfill/) still
// imports the bare `firebase-admin` specifier. From outside the package root
// Node/Vite resolution cannot walk up into functions/node_modules, so alias
// it (and the firestore subpath) to the same files every other test already
// resolves. No behavior change for existing suites — identical module code.
export default defineConfig({
  test: {
    // TIMEOUT POLICY — budgets import/worker cost, not slow assertions.
    //
    // Measured on this host (2 physical cores / 4 threads, ~12GB): because
    // isolate stays on, every test FILE gets a fresh forked worker and pays a
    // cold transform+import of its module graph. A single full run forks
    // hundreds of workers against those 4 threads, so import cost is
    // contended and spiky: a suite whose body takes 5ms can report
    // "Test timed out in 5000ms" purely from module loading, then pass alone.
    // That is a false red, and it burns real debugging time on every run.
    //
    // 20s/60s absorbs that import+setup cost. It is NOT permission to tolerate
    // a slow assertion: a test that needs more than ~1s of its OWN work is
    // still wrong — split it, or inject/fake the thing being awaited. Do not
    // raise these numbers to cover a hang, and never add retries: retries turn
    // a reproducible failure into an intermittent one.
    //
    // Emulator-backed suites still override hookTimeout on the CLI
    // (`--hookTimeout=120000` in package.json) because booting emulators is
    // genuinely minutes-long work; that override only raises the budget.
    testTimeout: 20_000,
    hookTimeout: 60_000,
    // Files run in separate PROCESSES, not threads.
    //
    // Several suites declare a capability as a module-load side effect because
    // the config module reads process.env at import time — e.g.
    // dispatch.autoRebook sets PORTER_ENABLED=true in vi.hoisted, while
    // dispatch.porter-retired asserts the unset default. Under the default
    // thread pool those files share one process.env, so the pair raced: the
    // full suite intermittently reported "is disabled when PORTER_ENABLED is
    // unset" as failing while passing in isolation. Fork isolation removes the
    // shared mutable state by construction instead of serialising the files.
    pool: "forks",
    // Emulator-backed suites are excluded from the default run because they
    // require a live emulator that `npm test` does not start (the deploy script
    // requires `npm test` to pass on a bare machine). They are NOT deleted or
    // weakened: `npm run test:storage-rules` wraps vitest in
    // `firebase emulators:exec`, which exports STORAGE_EMULATOR_HOST — and that
    // is what re-enables the file here. No extra dependency, no env plumbing.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      ...(process.env.STORAGE_EMULATOR_HOST ? [] : ["tests/storage.rules.test.ts"]),
      ...(process.env.FIRESTORE_EMULATOR_HOST
        ? []
        : [
            "tests/rules.cod-courier.emulator.test.ts",
            "tests/rules.settlements.emulator.test.ts",
            "tests/fr-checkout.rules.emulator.test.ts",
            "tests/rules.counter.cash.emulator.test.ts",
            "tests/rules.order-create.emulator.test.ts",
            "tests/capture.recovery.rules.emulator.test.ts",
            "tests/rules.branch-secrets.emulator.test.ts",
            "tests/rules.admins-registry.emulator.test.ts",
            "tests/rules.admin-stores-close-clamp.emulator.test.ts",
            "tests/rules.orders-walkin-server-owned.emulator.test.ts",
            "tests/rules.order-update-allowlist.emulator.test.ts",
            "tests/rules.pos-sync-divergences.emulator.test.ts",
            "tests/rules.ticket-staff-reads.emulator.test.ts",
            "tests/rules.chat-support-team.emulator.test.ts",
            "tests/rules.chat-branch-staff.emulator.test.ts",
            "tests/rules.chat-regional.emulator.test.ts",
            "tests/rules.chat-create-channel.emulator.test.ts",
            "tests/rules.ticket-client-mask.emulator.test.ts",
            "tests/rules.notifications-brand-mask.emulator.test.ts",
            "tests/rules.public-surfaces.emulator.test.ts",
            "tests/rules.registry-branch-scope.emulator.test.ts",
            "tests/rules.petpooja-server-owned.emulator.test.ts",
            "tests/rules.users-pin-server-owned.emulator.test.ts",
            "tests/rules.coupon-evidence.emulator.test.ts",
          ]),
    ],
  },
  resolve: {
    alias: [
      // B6-S1: ops tooling moved out of the deploy path (scripts/backfill/) still
      // imports the bare `firebase-admin` specifier. From outside the package root
      // Node/Vite resolution cannot walk up into functions/node_modules, so alias
      // it (and each modular subpath the source imports) to the same files every
      // other test already resolves. No behavior change for existing suites —
      // identical module code.
      //
      // The patterns are ANCHORED: Vite matches a string alias as a PATH PREFIX,
      // so a bare `"firebase-admin"` entry would also capture
      // `firebase-admin/firestore` and resolve it to `.../lib/index.js/firestore`.
      { find: /^firebase-admin$/, replacement: path.resolve(__dirname, "node_modules/firebase-admin/lib/index.js") },
      { find: /^firebase-admin\/app$/, replacement: path.resolve(__dirname, "node_modules/firebase-admin/lib/app/index.js") },
      { find: /^firebase-admin\/app-check$/, replacement: path.resolve(__dirname, "node_modules/firebase-admin/lib/app-check/index.js") },
      { find: /^firebase-admin\/auth$/, replacement: path.resolve(__dirname, "node_modules/firebase-admin/lib/auth/index.js") },
      { find: /^firebase-admin\/firestore$/, replacement: path.resolve(__dirname, "node_modules/firebase-admin/lib/firestore/index.js") },
      { find: /^firebase-admin\/messaging$/, replacement: path.resolve(__dirname, "node_modules/firebase-admin/lib/messaging/index.js") },
      { find: /^firebase-admin\/storage$/, replacement: path.resolve(__dirname, "node_modules/firebase-admin/lib/storage/index.js") },
      {
        find: "@burgonomics/shared",
        replacement: path.resolve(__dirname, "../shared/src"),
      },
    ],
  },
});
