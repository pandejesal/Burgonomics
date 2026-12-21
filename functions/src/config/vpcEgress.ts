import { setGlobalOptions } from "firebase-functions/v2/options";
import type { GlobalOptions, VpcEgressSetting } from "firebase-functions/v2/options";
import { config } from "./env";

/**
 * Static egress for Petpooja IP whitelisting.
 *
 * `firebase.json` also carries `functions[].vpcConnector`, but firebase-tools
 * (verified against 15.34.2) never reads that field: the CLI only serialises
 * `endpoint.vpc` from the backend manifest that the Functions SDK produces.
 * Nothing in firebase-tools turns the JSON stanza into
 * `serviceConfig.vpcConnector`, so a deploy can look configured and still
 * produce a revision with no connector. The SDK runtime option below is the
 * authoritative path; firebase.json keeps the stanza as documentation and as
 * the staging/no-staging assertion.
 *
 * This module is imported FIRST by `src/index.ts`. `setGlobalOptions` only
 * affects functions defined AFTER it runs, and several modules define their
 * v2 functions at import time, so the call has to happen before any other
 * import of the entrypoint is evaluated.
 */
export const PRODUCTION_PROJECT_ID = "burgonomics-prod";
export const PRODUCTION_VPC_CONNECTOR = `projects/${PRODUCTION_PROJECT_ID}/locations/asia-south1/connectors/burgonomics-conn`;
export const PRODUCTION_VPC_EGRESS_SETTINGS: VpcEgressSetting = "ALL_TRAFFIC";

/**
 * VPC runtime options for one project.
 *
 * The connector exists only in the production project. Staging
 * (`burgonomics-7faa8`) has no connector, so returning an empty object there is
 * what keeps `firebase.staging.json` deploys unchanged. An undetermined project
 * is treated as non-production: attaching a connector from another project
 * would fail the deploy, and silently inheriting production egress is worse.
 */
export function vpcRuntimeOptions(
  projectId: string | undefined
): Pick<GlobalOptions, "vpcConnector" | "vpcConnectorEgressSettings"> {
  if (String(projectId ?? "").trim().toLowerCase() !== PRODUCTION_PROJECT_ID) {
    return {};
  }
  return {
    vpcConnector: PRODUCTION_VPC_CONNECTOR,
    vpcConnectorEgressSettings: PRODUCTION_VPC_EGRESS_SETTINGS,
  };
}

/**
 * Applies the production connector as a global default for every v2 function.
 *
 * Called at import time by design (see the module comment). It is a no-op
 * outside the production project and never calls `setGlobalOptions` with an
 * empty object, so it cannot clobber another global default.
 */
export function applyVpcGlobalOptions(
  projectId: string | undefined = config.firebase.projectId
): void {
  const options = vpcRuntimeOptions(projectId);
  if (options.vpcConnector) {
    setGlobalOptions(options);
  }
}

applyVpcGlobalOptions();
