import { assertProductionKeys, deploymentEnv } from "./env";

/**
 * One boot assertion per process, shared by the HTTP middleware and EVERY
 * scheduled function. The check must run BEFORE the flag flips: a failed assert
 * keeps refusing later invocations instead of silently going live with missing
 * credentials or an ambiguous environment.
 *
 * Kept out of index.ts so a scheduler cannot quietly bypass it. Deliberately
 * lazy (first invocation, not module import): Firebase's deploy-time source
 * analysis loads functions in a bare node process with no env injected, and an
 * import-time throw makes `firebase deploy` fail before any code can ship.
 */
let productionKeysAsserted = false;

export function enforceProductionKeysOnce(): void {
  if (productionKeysAsserted) return;
  assertProductionKeys();
  productionKeysAsserted = true;
}

/**
 * Fail-closed entry guard for onSchedule handlers.
 *
 * `assertProductionKeys` already calls deploymentEnv(), but the "once" latch
 * can be set by an HTTP request in the same process — calling deploymentEnv()
 * HERE as well keeps an environment change after that first request from
 * slipping a scheduler into a mock branch. An unset BURGONOMICS_ENV (with no
 * explicit NODE_ENV=production) throws before the handler touches Firestore.
 */
export function assertScheduledRuntime(): void {
  deploymentEnv();
  enforceProductionKeysOnce();
}
