import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { clearGlobalOptions } from "firebase-functions/v2/options";

/**
 * Production static egress for the Petpooja IP whitelist.
 *
 * firebase.json's `functions[].vpcConnector` is NOT applied by firebase-tools
 * (15.34.2 only serialises `endpoint.vpc` from the SDK backend manifest), so
 * these tests pin the runtime option that actually reaches the deployed
 * serviceConfig: `setGlobalOptions` in src/config/vpcEgress.ts, imported
 * before any function-defining module by the entrypoint.
 */
const FUNCTIONS_ROOT = path.resolve(__dirname, "..");
const PRODUCTION_PROJECT = "burgonomics-prod";
const STAGING_PROJECT = "burgonomics-7faa8";
const PRODUCTION_CONNECTOR = `projects/${PRODUCTION_PROJECT}/locations/asia-south1/connectors/burgonomics-conn`;

const PROJECT_ENV_KEYS = [
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT",
  "FIREBASE_PROJECT_ID",
  "FIREBASE_CONFIG",
  "FIREBASE_SERVICE_ACCOUNT",
] as const;

function clearProjectEnv(): void {
  for (const key of PROJECT_ENV_KEYS) delete process.env[key];
}

interface EndpointVpc {
  connector?: string;
  egressSettings?: string;
}

beforeEach(() => {
  // Global options live on a globalThis symbol shared across module instances,
  // so module reset alone would leak production settings into the next test.
  clearGlobalOptions();
  vi.resetModules();
  clearProjectEnv();
});

afterEach(() => {
  clearGlobalOptions();
  clearProjectEnv();
});

/** Defines one real v2 HTTPS function after loading the VPC config module. */
async function endpointFor(projectId?: string): Promise<{ vpc?: EndpointVpc }> {
  clearProjectEnv();
  if (projectId !== undefined) process.env.GCLOUD_PROJECT = projectId;
  const { onRequest } = await import("firebase-functions/v2/https");
  await import("../src/config/vpcEgress");
  const handler = onRequest(async (_req, res) => {
    res.status(204).end();
  });
  return (handler as unknown as { __endpoint: { vpc?: EndpointVpc } }).__endpoint;
}

describe("production VPC egress annotation", () => {
  it("attaches the production connector with ALL_TRAFFIC on burgonomics-prod", async () => {
    const endpoint = await endpointFor(PRODUCTION_PROJECT);
    expect(endpoint.vpc).toEqual({
      connector: PRODUCTION_CONNECTOR,
      egressSettings: "ALL_TRAFFIC",
    });
  });

  it("never attaches a VPC connector in staging", async () => {
    // The SDK still emits a RESET_VALUE marker for the vpc field (the CLI
    // clears any externally-added connector). What matters is that no
    // connector/egress is requested.
    const endpoint = await endpointFor(STAGING_PROJECT);
    expect(endpoint.vpc?.connector).toBeUndefined();
    expect(endpoint.vpc?.egressSettings).toBeUndefined();
  });

  it("never inherits production egress when the project is undetermined", async () => {
    const endpoint = await endpointFor(undefined);
    expect(endpoint.vpc?.connector).toBeUndefined();
    expect(endpoint.vpc?.egressSettings).toBeUndefined();
  });

  it("normalizes the project id and refuses every other project", async () => {
    const { vpcRuntimeOptions } = await import("../src/config/vpcEgress");
    expect(vpcRuntimeOptions(`  ${PRODUCTION_PROJECT.toUpperCase()} `)).toEqual({
      vpcConnector: PRODUCTION_CONNECTOR,
      vpcConnectorEgressSettings: "ALL_TRAFFIC",
    });
    expect(vpcRuntimeOptions(STAGING_PROJECT)).toEqual({});
    expect(vpcRuntimeOptions("")).toEqual({});
    expect(vpcRuntimeOptions(undefined)).toEqual({});
  });
});

describe("production entrypoint applies the connector to every v2 function", () => {
  it(
    "annotates the HTTPS api, a scheduler and a trigger defined in an imported module",
    async () => {
      process.env.GCLOUD_PROJECT = PRODUCTION_PROJECT;
      const entrypoint = await import("../src/index");
      const exported = [
        entrypoint.api,
        entrypoint.hourlyPetpoojaMenuSync,
        // Defined at module load inside ./modules/notifications/triggers.ts,
        // i.e. after the first import has already run setGlobalOptions.
        entrypoint.onOrderCreatedNotificationTrigger,
      ];
      for (const fn of exported) {
        const endpoint = (fn as unknown as { __endpoint: { id?: string; vpc?: EndpointVpc } })
          .__endpoint;
        expect(endpoint.vpc?.connector, endpoint.id).toBe(PRODUCTION_CONNECTOR);
        expect(endpoint.vpc?.egressSettings, endpoint.id).toBe("ALL_TRAFFIC");
      }
    },
    120_000
  );
});

describe("functions entrypoint ordering", () => {
  it("imports the VPC egress module before any other import", () => {
    const source = readFileSync(path.join(FUNCTIONS_ROOT, "src/index.ts"), "utf8");
    const firstImport = source.match(/^import\b.*$/m)?.[0];
    expect(firstImport).toBe('import "./config/vpcEgress";');
  });
});
