"use strict";

/**
 * Hermetic tests for scripts/validate-mobile-hosting.cjs.
 *
 *   node --test scripts/validate-mobile-hosting.test.cjs
 *
 * Zero dependencies, zero network, zero builds. Every case builds a throwaway
 * fixture under os.tmpdir() and tears it down afterwards; the real repo tree is
 * only ever read.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { validate, render, matches } = require("./validate-mobile-hosting.cjs");

const AASA_GOOD = {
  applinks: { apps: [], details: [{ appIDs: ["ABCDE12345.com.burgonomics"], components: [{ "/": "/orders/*" }] }] },
  webcredentials: { apps: ["ABCDE12345.com.burgonomics"] },
};
const AASA_TEAMID = JSON.parse(JSON.stringify(AASA_GOOD).replaceAll("ABCDE12345", "TEAMID"));
/** Real 32-byte certificate fingerprints (the shipped assetlinks values). */
const CUSTOMER_CERT_FINGERPRINT =
  "15:3F:30:0D:12:CB:D6:8C:A2:2C:D6:C7:1C:32:41:41:C6:47:A2:4B:47:0C:BD:6C:3E:54:C3:FD:A6:E5:CD:54";
const PARTNER_CERT_FINGERPRINT =
  "25:C9:63:BC:E4:6F:15:A4:0B:2D:D6:34:88:6F:83:25:BA:D4:34:32:8F:8C:CC:A7:83:68:73:62:8E:C3:CF:D7";
const ASSETLINKS = [
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "com.burgonomics",
      sha256_cert_fingerprints: [CUSTOMER_CERT_FINGERPRINT],
    },
  },
];

/** The partner app layout: same shared hosting origins, its own bundle/application id. */
const PARTNER_PUBLISH_DIR = "burgonomics-partner/dist/mobile";
const PARTNER_PBXPROJ = "PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics.partner;\nCURRENT_PROJECT_VERSION = 1;\n";
const PARTNER_ASSETLINKS = [
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "com.burgonomics.partner",
      sha256_cert_fingerprints: [PARTNER_CERT_FINGERPRINT],
    },
  },
];

/**
 * What both apps actually generate: one AASA shared by every hosting origin,
 * authorizing BOTH app ids (customer `com.burgonomics`, partner
 * `com.burgonomics.partner`).
 */
const SHARED_AASA = {
  applinks: {
    apps: [],
    details: [
      {
        appIDs: ["ABCDE12345.com.burgonomics", "ABCDE12345.com.burgonomics.partner"],
        components: [{ "/": "/orders/*" }],
      },
    ],
  },
  webcredentials: {
    apps: ["ABCDE12345.com.burgonomics", "ABCDE12345.com.burgonomics.partner"],
  },
};

const GOOD_IGNORE = ["firebase.json", "**/node_modules/**", "**/.DS_Store", "**/*.log"];
const JSON_HEADER = [
  { source: "**", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] },
  {
    source: "/.well-known/apple-app-site-association",
    headers: [{ key: "Content-Type", value: "application/json" }],
  },
  {
    source: "/.well-known/assetlinks.json",
    headers: [{ key: "Content-Type", value: "application/json" }],
  },
];

/** Build a throwaway repo root shaped like the real one (customer app layout). */
function makeFixture({
  ignore = GOOD_IGNORE,
  headers = JSON_HEADER,
  publishDir = "burgonomics-foundation-core/dist/mobile",
  aasa = AASA_GOOD,
  assetlinks = ASSETLINKS,
  omitWellKnown = null,
  pbxproj = 'PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics;\nCURRENT_PROJECT_VERSION = 1;\nPRODUCT_BUNDLE_IDENTIFIER = com.burgonomics;\n',
  applicationId = "com.burgonomics",
  // "present" (default), "absent" (no platform dir at all), "missing-file"
  // (platform dir exists, identity file does not) or "no-identifier".
  ios = "present",
  android = "present",
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r18-hosting-"));
  const pub = path.join(root, publishDir);
  fs.mkdirSync(path.join(pub, "assets"), { recursive: true });
  fs.writeFileSync(path.join(pub, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(pub, "assets", "app-abc123.js"), "console.log(1)");

  if (!omitWellKnown) {
    fs.mkdirSync(path.join(pub, ".well-known"), { recursive: true });
    if (aasa) fs.writeFileSync(path.join(pub, ".well-known", "apple-app-site-association"), JSON.stringify(aasa));
    if (assetlinks) fs.writeFileSync(path.join(pub, ".well-known", "assetlinks.json"), JSON.stringify(assetlinks));
  }

  fs.writeFileSync(
    path.join(root, "firebase.json"),
    JSON.stringify(
      { hosting: [{ target: "burgonomics-app", public: publishDir, ignore, headers }] },
      null,
      2,
    ),
  );

  // The owning app root follows the publish dir, exactly like the real repo
  // (`burgonomics-foundation-core/dist/mobile` -> `burgonomics-foundation-core`).
  const appRoot = publishDir.split(/[\\/]/)[0] || "burgonomics-foundation-core";
  if (ios !== "absent") {
    const iosDir = path.join(root, appRoot, "ios", "App", "App.xcodeproj");
    fs.mkdirSync(iosDir, { recursive: true });
    if (ios === "present") fs.writeFileSync(path.join(iosDir, "project.pbxproj"), pbxproj);
    else if (ios === "no-identifier")
      fs.writeFileSync(path.join(iosDir, "project.pbxproj"), "CURRENT_PROJECT_VERSION = 1;\n");
    // "missing-file": the project directory exists but project.pbxproj does not.
  }
  if (android !== "absent") {
    const androidDir = path.join(root, appRoot, "android", "app");
    fs.mkdirSync(androidDir, { recursive: true });
    if (android === "present")
      fs.writeFileSync(
        path.join(androidDir, "build.gradle"),
        `namespace = "${applicationId}"\napplicationId "${applicationId}"\n`,
      );
    else if (android === "no-identifier")
      fs.writeFileSync(path.join(androidDir, "build.gradle"), 'namespace = "com.burgonomics"\n');
    // "missing-file": the android/app directory exists but build.gradle does not.
  }

  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function levels(findings, check) {
  return findings.filter((f) => f.check === check).map((f) => f.level);
}

/* ------------------------------------------------------------------ */

test("glob matcher covers the pattern shapes hosting ignore/header use", () => {
  assert.equal(matches("**/.DS_Store", ".DS_Store"), true);
  assert.equal(matches("**/.DS_Store", "assets/.DS_Store"), true);
  assert.equal(matches("**/.DS_Store", ".well-known/apple-app-site-association"), false);
  assert.equal(matches("**/node_modules/**", "node_modules/x/y.js"), true);
  assert.equal(matches("**/node_modules/**", ".well-known/assetlinks.json"), false);
  assert.equal(matches("firebase.json", "firebase.json"), true);
  assert.equal(matches("**/*.log", "assets/debug.log"), true);
  assert.equal(matches("**/*.log", "assets/debug.txt"), false);
  assert.equal(matches("assets/**", "assets/app-abc123.js"), true);
  assert.equal(matches("assets/**", "index.html"), false);
  assert.equal(matches(".well-known/apple-app-site-association", ".well-known/apple-app-site-association"), true);
  // regex metacharacters in a literal segment must not leak
  assert.equal(matches("**/.firebase/**", ".firebase/hosting.json"), true);
  assert.equal(matches("**/Thumbs.db", "images/ThumbsXdb"), false);
});

test("glob matcher refuses shapes it cannot model instead of guessing", () => {
  assert.throws(() => matches("a{b,c}/x", "a/x"), /unsupported glob segment/);
  assert.throws(() => matches("a+b/x", "a+b/x"), /unsupported glob segment/);
});

test("healthy config produces no FAIL findings", () => {
  const fx = makeFixture();
  try {
    const findings = validate({ repoRoot: fx.root });
    const fails = findings.filter((f) => f.level === "FAIL");
    assert.deepEqual(fails, [], render(findings));
    assert.ok(findings.some((f) => f.check === "well-known-not-ignored" && f.level === "PASS"));
    assert.ok(findings.some((f) => f.check === "aasa-teamid-resolved" && f.level === "PASS"));
    assert.ok(findings.some((f) => f.check === "aasa-bundleid" && f.level === "PASS"));
    assert.ok(findings.some((f) => f.check === "assetlinks-package" && f.level === "PASS"));
    assert.ok(findings.some((f) => f.check === "json-content-type" && f.level === "PASS"));
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: a blanket dotfile ignore pattern is rejected", () => {
  // This is the historical `**/.*` shape that puts .well-known at risk.
  const fx = makeFixture({ ignore: ["firebase.json", "**/.*", "**/node_modules/**"] });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.ok(levels(findings, "ignore-no-dotfile-blanket").includes("FAIL"), render(findings));
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: negation re-includes are rejected as dead config", () => {
  const fx = makeFixture({ ignore: [...GOOD_IGNORE, "!**/.well-known/**"] });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.ok(levels(findings, "ignore-no-negation").includes("FAIL"), render(findings));
  } finally {
    fx.cleanup();
  }
});

test("a .well-known file matched by an ignore pattern is reported", () => {
  const fx = makeFixture({ ignore: [...GOOD_IGNORE, "**/.well-known/**"] });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "well-known-not-ignored" && f.level === "FAIL");
    assert.equal(hit.length, 2, render(findings));
    assert.match(hit[0].detail, /\*\*\/\.well-known\/\*\*/);
  } finally {
    fx.cleanup();
  }
});

test("missing publish dir FAILs with a build hint", () => {
  const fx = makeFixture();
  fs.rmSync(path.join(fx.root, "burgonomics-foundation-core", "dist"), { recursive: true, force: true });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "publish-dir-exists" && f.level === "FAIL");
    assert.equal(hit.length, 1);
    assert.match(hit[0].detail, /build:mobile/);
  } finally {
    fx.cleanup();
  }
});

test("publish dir without .well-known FAILs per file", () => {
  const fx = makeFixture({ omitWellKnown: true });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "well-known-present" && f.level === "FAIL");
    assert.equal(hit.length, 2, render(findings));
  } finally {
    fx.cleanup();
  }
});

test("unresolved TEAMID placeholder FAILs, and --allow-unresolved-teamid downgrades it to WARN", () => {
  const fx = makeFixture({ aasa: AASA_TEAMID });
  try {
    const strict = validate({ repoRoot: fx.root });
    const hit = strict.filter((f) => f.check === "aasa-teamid-resolved" && f.level === "FAIL");
    assert.equal(hit.length, 1, render(strict));
    assert.match(hit[0].detail, /will not invent one/);

    const lax = validate({ repoRoot: fx.root, allowUnresolvedTeamId: true });
    assert.deepEqual(levels(lax, "aasa-teamid-resolved"), ["WARN"]);
    assert.equal(lax.filter((f) => f.level === "FAIL").length, 0, render(lax));
  } finally {
    fx.cleanup();
  }
});

test("missing JSON content-type headers FAIL for both Apple/Android association files", () => {
  const fx = makeFixture({
    headers: [{ source: "**", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] }],
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "json-content-type" && f.level === "FAIL");
    assert.equal(hit.length, 2, render(findings));
  } finally {
    fx.cleanup();
  }
});

test("AASA appID that does not match the shipped bundle id FAILs", () => {
  const fx = makeFixture({
    aasa: JSON.parse(JSON.stringify(AASA_GOOD).replaceAll("com.burgonomics", "com.oldapp")),
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "aasa-bundleid" && f.level === "FAIL");
    assert.equal(hit.length, 1, render(findings));
  } finally {
    fx.cleanup();
  }
});

test("assetlinks package_name that does not match applicationId FAILs", () => {
  const fx = makeFixture({
    assetlinks: [
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: { namespace: "android_app", package_name: "com.someoneelse", sha256_cert_fingerprints: [CUSTOMER_CERT_FINGERPRINT] },
      },
    ],
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "assetlinks-package" && f.level === "FAIL");
    assert.equal(hit.length, 1, render(findings));
  } finally {
    fx.cleanup();
  }
});

test("assetlinks listing both apps (customer + partner) PASSes for each site", () => {
  const fx = makeFixture({
    assetlinks: [
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: { namespace: "android_app", package_name: "com.burgonomics", sha256_cert_fingerprints: [CUSTOMER_CERT_FINGERPRINT] },
      },
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: { namespace: "android_app", package_name: "com.burgonomics.partner", sha256_cert_fingerprints: [PARTNER_CERT_FINGERPRINT] },
      },
    ],
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "assetlinks-package" && f.level === "FAIL");
    assert.equal(hit.length, 0, render(findings));
    assert.ok(findings.some((f) => f.check === "assetlinks-package" && f.level === "PASS"));
  } finally {
    fx.cleanup();
  }
});

test("legacy AASA shape (details[].appID + paths[]) is accepted, not reported empty", () => {
  // The partner site ships the pre-Team-ID-AASA format; iOS still honours it.
  const fx = makeFixture({
    aasa: { applinks: { apps: [], details: [{ appID: "ABCDE12345.com.burgonomics", paths: ["*"] }] } },
    assetlinks: null,
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-appids"), ["PASS"], render(findings));
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["PASS"], render(findings));
    assert.deepEqual(levels(findings, "assetlinks-package"), [], render(findings));
  } finally {
    fx.cleanup();
  }
});

test("shared AASA listing BOTH apps PASSes on the partner site (W26-R4 P1)", () => {
  // Both apps publish the same AASA on the shared hosting origins. Before the
  // fix every appID was compared only against the owning app's pbxproj ids, so
  // the customer entry failed endsWith('.com.burgonomics.partner') and the gate
  // could never pass once APPLE_TEAM_ID exists.
  const fx = makeFixture({
    publishDir: PARTNER_PUBLISH_DIR,
    pbxproj: PARTNER_PBXPROJ,
    applicationId: "com.burgonomics.partner",
    assetlinks: PARTNER_ASSETLINKS,
    aasa: SHARED_AASA,
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(findings.filter((f) => f.level === "FAIL"), [], render(findings));
    assert.ok(findings.some((f) => f.check === "aasa-bundleid" && f.level === "PASS"), render(findings));
  } finally {
    fx.cleanup();
  }
});

test("shared AASA listing BOTH apps PASSes on the customer site too (W26-R4 P1)", () => {
  const fx = makeFixture({ aasa: SHARED_AASA });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(findings.filter((f) => f.level === "FAIL"), [], render(findings));
  } finally {
    fx.cleanup();
  }
});

test("shared AASA with ONLY the sibling app id FAILs: the owning app stays uncovered (W26-R4 P1)", () => {
  const fx = makeFixture({
    publishDir: PARTNER_PUBLISH_DIR,
    pbxproj: PARTNER_PBXPROJ,
    applicationId: "com.burgonomics.partner",
    assetlinks: PARTNER_ASSETLINKS,
    aasa: {
      applinks: { apps: [], details: [{ appIDs: ["ABCDE12345.com.burgonomics"] }] },
      webcredentials: { apps: [] },
    },
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["FAIL"], render(findings));
    assert.match(
      findings.find((f) => f.check === "aasa-bundleid").detail,
      /primary app bundle id com\.burgonomics\.partner/,
    );
  } finally {
    fx.cleanup();
  }
});

test("an unknown stray app id FAILs even when the owning app is covered (W26-R4 P1)", () => {
  const fx = makeFixture({
    aasa: {
      applinks: {
        apps: [],
        details: [{ appIDs: ["ABCDE12345.com.burgonomics", "ABCDE12345.com.someoneelse"] }],
      },
      webcredentials: { apps: [] },
    },
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["FAIL"], render(findings));
    assert.match(findings.find((f) => f.check === "aasa-bundleid").detail, /com\.someoneelse/);
  } finally {
    fx.cleanup();
  }
});

test("a malformed app id without a TeamID prefix FAILs closed (W26-R4 P1)", () => {
  const fx = makeFixture({
    aasa: {
      applinks: { apps: [], details: [{ appIDs: ["com.burgonomics"] }] },
      webcredentials: { apps: [] },
    },
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["FAIL"], render(findings));
    assert.match(findings.find((f) => f.check === "aasa-bundleid").detail, /not a well-formed/);
  } finally {
    fx.cleanup();
  }
});

test("render survives an empty findings list instead of throwing", () => {
  assert.match(render([]), /nothing to report/);
  assert.match(render(undefined), /nothing to report/);
});

test("malformed firebase.json and empty hosting FAIL loudly instead of throwing", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r18-hosting-bad-"));
  try {
    fs.writeFileSync(path.join(root, "firebase.json"), "{ not json");
    let findings = validate({ repoRoot: root });
    assert.deepEqual(levels(findings, "firebase-json-parses"), ["FAIL"]);

    fs.writeFileSync(path.join(root, "firebase.json"), JSON.stringify({ hosting: [] }));
    findings = validate({ repoRoot: root });
    assert.deepEqual(levels(findings, "hosting-present"), ["FAIL"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("APPLE_TEAM_ID pins every AASA team, including when the iOS project is absent", () => {
  const previous = process.env.APPLE_TEAM_ID;
  process.env.APPLE_TEAM_ID = "ABCDE12345";
  const matching = makeFixture({ aasa: AASA_GOOD, ios: "absent" });
  const mismatch = makeFixture({ aasa: AASA_GOOD, ios: "absent" });
  try {
    process.env.APPLE_TEAM_ID = "ABCDE12345";
    let findings = validate({ repoRoot: matching.root });
    assert.deepEqual(levels(findings, "aasa-teamid-pin"), ["PASS"], render(findings));

    process.env.APPLE_TEAM_ID = "ZZZZZ99999";
    findings = validate({ repoRoot: mismatch.root });
    assert.deepEqual(levels(findings, "aasa-teamid-pin"), ["FAIL"], render(findings));

    const mixed = makeFixture({
      aasa: {
        applinks: {
          apps: [],
          details: [
            { appIDs: ["ABCDE12345.com.burgonomics", "ZZZZZ99999.com.burgonomics.partner"], components: [{ "/": "/orders/*" }] },
          ],
        },
        webcredentials: { apps: ["ABCDE12345.com.burgonomics"] },
      },
    });
    try {
      process.env.APPLE_TEAM_ID = "ABCDE12345";
      findings = validate({ repoRoot: mixed.root });
      assert.deepEqual(levels(findings, "aasa-teamid-pin"), ["FAIL"], render(findings));
    } finally {
      mixed.cleanup();
    }
  } finally {
    if (previous === undefined) delete process.env.APPLE_TEAM_ID;
    else process.env.APPLE_TEAM_ID = previous;
    matching.cleanup();
    mismatch.cleanup();
  }
});

test("hosting deploy lane passes APPLE_TEAM_ID to the validator and restricts app refs to main", () => {
  const workflowPath = path.join(REPO_ROOT_FALLBACK(), ".github", "workflows", "deploy-hosting.yml");
  const yml = fs.readFileSync(workflowPath, "utf8");
  const validatorAt = yml.indexOf("Validate mobile hosting");
  assert.ok(validatorAt !== -1, "validator step missing");
  const nextStep = yml.indexOf("- name:", validatorAt + 1);
  const block = yml.slice(validatorAt, nextStep === -1 ? yml.length : nextStep);
  assert.match(
    block,
    /APPLE_TEAM_ID:\s*\$\{\{\s*secrets\.APPLE_TEAM_ID\s*\}\}/,
    "validator step must receive APPLE_TEAM_ID for the AASA team pin",
  );
  assert.match(
    yml,
    /production hosting builds may only use main/,
    "hosting deploy must reject app refs other than main",
  );
});

test("hosting deploy lane sets TEAM_ID and validates before deploying (no unresolved-teamid allowance)", () => {
  const workflowPath = path.join(REPO_ROOT_FALLBACK(), ".github", "workflows", "deploy-hosting.yml");
  const yml = fs.readFileSync(workflowPath, "utf8");
  assert.ok(yml.includes("TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}"), "hosting lane must set TEAM_ID from APPLE_TEAM_ID");
  for (const step of ["Build customer publish dir", "Build partner publish dir"]) {
    const at = yml.indexOf(step);
    assert.ok(at !== -1, `${step} step missing`);
    const start = yml.lastIndexOf("- name:", at);
    const next = yml.indexOf("- name:", at);
    const block = yml.slice(start, next === -1 ? yml.length : next);
    assert.ok(
      block.includes("TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}"),
      `${step} must receive APPLE_TEAM_ID so its AASA is generated from the real team`,
    );
  }
  const validateAt = yml.indexOf("node scripts/validate-mobile-hosting.cjs");
  const deployAt = yml.indexOf("firebase deploy --config firebase.json --project burgonomics-prod --only hosting");
  assert.ok(validateAt !== -1 && deployAt !== -1 && validateAt < deployAt, "validator must gate the hosting deploy");
  assert.ok(!yml.includes("validate-mobile-hosting.cjs --allow-unresolved-teamid"), "production hosting must fail on unresolved TEAMID");
});

function REPO_ROOT_FALLBACK() {
  return path.resolve(__dirname, "..");
}

test("the real root firebase.json passes every structural guard", () => {
  // Structural only: the repo has no dist/mobile until someone builds, and the
  // published AASA still carries TEAMID, so those two FAIL rows are expected.
  const findings = validate({ repoRoot: path.resolve(__dirname, "..") });
  const structural = ["ignore-no-dotfile-blanket", "ignore-no-negation", "json-content-type"];
  for (const check of structural) {
    const bad = findings.filter((f) => f.check === check && f.level === "FAIL");
    assert.deepEqual(bad, [], `${check}\n${render(findings)}`);
  }
});

test("REGRESSION: firebase.staging.json is validated too, not just firebase.json", () => {
  // Round-7 finding W2-R7-F7: the preflight read only firebase.json, so a
  // staging header/ignore change could not turn it red. A staging customer site
  // without the JSON content-type rules must FAIL here.
  const fx = makeFixture();
  try {
    fs.writeFileSync(
      path.join(fx.root, "firebase.staging.json"),
      JSON.stringify(
        {
          hosting: [
            {
              target: "burgonomics-app",
              public: "burgonomics-foundation-core/dist/mobile",
              ignore: GOOD_IGNORE,
              headers: [{ source: "**", headers: [{ key: "X-Content-Type-Options", value: "nosniff" }] }],
            },
          ],
        },
        null,
        2,
      ),
    );
    const findings = validate({ repoRoot: fx.root });
    const fails = findings.filter((f) => f.check === "json-content-type" && f.level === "FAIL");
    assert.equal(fails.length, 2, render(findings));
    assert.ok(
      fails.every((f) => f.site.startsWith("firebase.staging.json:")),
      `staging FAILs must be attributed to firebase.staging.json:\n${render(findings)}`,
    );
  } finally {
    fx.cleanup();
  }
});

test("a healthy firebase.staging.json adds no FAIL rows for the customer site", () => {
  const fx = makeFixture();
  try {
    fs.copyFileSync(
      path.join(__dirname, "..", "firebase.staging.json"),
      path.join(fx.root, "firebase.staging.json"),
    );
    const findings = validate({ repoRoot: fx.root });
    const stagingCustomer = findings.filter((f) => f.site === "firebase.staging.json:burgonomics-app");
    // Non-vacuity: the staging site was actually evaluated (the partner target
    // legitimately FAILs here because the fixture builds only the customer dir).
    assert.ok(
      stagingCustomer.some((f) => f.check === "aasa-bundleid" && f.level === "PASS"),
      render(findings),
    );
    assert.deepEqual(
      stagingCustomer.filter((f) => f.level === "FAIL"),
      [],
      render(findings),
    );
  } finally {
    fx.cleanup();
  }
});
/* ------------------------------------------------------------------ *
 * Regressions found in independent review (2026-10-23)
 * ------------------------------------------------------------------ */

test("REGRESSION: several distinct bundle ids do not downgrade the AASA check to SKIP", () => {
  // A project with a Debug-suffix target has >1 PRODUCT_BUNDLE_IDENTIFIER.
  // Before the fix readBundleId() returned null, so an AASA appID pointing at a
  // completely different app silently produced SKIP and exit 0.
  const fx = makeFixture({
    pbxproj:
      "PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics;\n" +
      "PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics.debug;\n",
    aasa: {
      applinks: { apps: [], details: [{ appIDs: ["ABCDE12345.com.some.other.app"] }] },
      webcredentials: { apps: [] },
    },
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["FAIL"], render(findings));
    const hit = findings.find((f) => f.check === "aasa-bundleid");
    assert.match(hit.detail, /com\.burgonomics\.debug/);
    assert.match(hit.detail, /universal links stay dead/);
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: an ignore glob the matcher cannot model FAILs and still checks existence", () => {
  // `**/{.*,**/.*}` is a real Firebase/glob shape that drops dot directories.
  // Before the fix it produced only a WARN and returned early, so a missing
  // .well-known was never reported either.
  const fx = makeFixture({ ignore: ["firebase.json", "**/{.*,**/.*}"], omitWellKnown: true });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "ignore-unsupported"), ["FAIL"], render(findings));
    assert.equal(
      findings.filter((f) => f.check === "well-known-present" && f.level === "FAIL").length,
      2,
      render(findings),
    );
    const overlap = findings.filter((f) => f.check === "well-known-not-ignored");
    assert.deepEqual(overlap.map((f) => f.level), [], render(findings));
    assert.ok(findings.some((f) => f.level === "FAIL"));
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: an unmodellable ignore glob SKIPs overlap instead of claiming PASS", () => {
  const fx = makeFixture({ ignore: ["firebase.json", "**/{.*,**/.*}"] });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "ignore-unsupported"), ["FAIL"], render(findings));
    assert.deepEqual(
      findings.filter((f) => f.check === "well-known-not-ignored").map((f) => f.level),
      ["SKIP", "SKIP"],
      render(findings),
    );
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: a WRONG Content-Type (not just a missing one) FAILs", () => {
  const headers = JSON_HEADER.map((rule) => ({
    ...rule,
    headers: rule.headers.map((h) =>
      String(h.key).toLowerCase() === "content-type" ? { ...h, value: "text/plain" } : h,
    ),
  }));
  const fx = makeFixture({ headers });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.equal(
      findings.filter((f) => f.check === "json-content-type" && f.level === "FAIL").length,
      2,
      render(findings),
    );
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: a later covering text/plain rule overrides an earlier JSON rule (last match wins)", () => {
  // Firebase applies matching header rules in order and the LAST match wins.
  // A JSON rule shadowed by a later catch-all text/plain is the config the
  // client actually receives, so it must FAIL for both association files.
  const headers = [
    ...JSON_HEADER,
    { source: "**", headers: [{ key: "Content-Type", value: "text/plain" }] },
  ];
  const fx = makeFixture({ headers });
  try {
    const findings = validate({ repoRoot: fx.root });
    const fails = findings.filter((f) => f.check === "json-content-type" && f.level === "FAIL");
    assert.equal(fails.length, 2, render(findings));
    for (const finding of fails) {
      assert.match(finding.detail, /LAST matching header wins/, finding.detail);
      assert.match(finding.detail, /text\/plain/, finding.detail);
    }
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: text/plain shadowed by a later JSON rule PASSes (parameters allowed)", () => {
  const headers = [
    { source: "**", headers: [{ key: "Content-Type", value: "text/plain" }] },
    {
      source: "/.well-known/apple-app-site-association",
      headers: [{ key: "Content-Type", value: "Application/JSON" }],
    },
    {
      source: "/.well-known/assetlinks.json",
      headers: [{ key: "Content-Type", value: "application/json; charset=utf-8" }],
    },
  ];
  const fx = makeFixture({ headers });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.equal(
      findings.filter((f) => f.check === "json-content-type" && f.level === "FAIL").length,
      0,
      render(findings),
    );
    const passes = findings.filter((f) => f.check === "json-content-type" && f.level === "PASS");
    assert.equal(passes.length, 2, render(findings));
  } finally {
    fx.cleanup();
  }
});

test("the shipped firebase.json and firebase.staging.json keep application/json as the effective Content-Type", () => {
  const root = path.resolve(__dirname, "..");
  const findings = validate({ repoRoot: root });
  const jsonFindings = findings.filter((f) => f.check === "json-content-type");
  assert.equal(jsonFindings.length, 8, render(findings));
  const bad = jsonFindings.filter((f) => f.level !== "PASS");
  assert.deepEqual(
    bad.map((f) => `${f.site}: ${f.detail}`),
    [],
    render(findings),
  );
});
test("REGRESSION: an AASA that authorizes only an extension target FAILs", () => {
  // App + NotificationService extension: an AASA listing only the extension id
  // authorizes no app, so the primary bundle must be covered explicitly.
  const fx = makeFixture({
    pbxproj:
      "PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics;\n" +
      "PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics.NotificationService;\n",
    aasa: {
      applinks: { apps: [], details: [{ appIDs: ["ABCDE12345.com.burgonomics.NotificationService"] }] },
      webcredentials: { apps: [] },
    },
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["FAIL"], render(findings));
    assert.match(findings.find((f) => f.check === "aasa-bundleid").detail, /primary app bundle id com\.burgonomics/);
  } finally {
    fx.cleanup();
  }
});

test("extension ids do not have to be listed in the AASA (no false positive)", () => {
  const fx = makeFixture({
    pbxproj:
      "PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics;\n" +
      "PRODUCT_BUNDLE_IDENTIFIER = com.burgonomics.NotificationService;\n",
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["PASS"], render(findings));
  } finally {
    fx.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * Wave 27 R4#2: an existing native project without a readable
 * identity file must FAIL, never SKIP to exit 0.
 * ------------------------------------------------------------------ */

test("REGRESSION: an existing iOS project without a readable bundle id FAILs instead of SKIPping", () => {
  for (const mode of ["missing-file", "no-identifier"]) {
    const fx = makeFixture({ ios: mode });
    try {
      const findings = validate({ repoRoot: fx.root });
      const hit = findings.filter((f) => f.check === "aasa-bundleid");
      assert.deepEqual(hit.map((f) => f.level), ["FAIL"], `${mode}\n${render(findings)}`);
      assert.match(hit[0].detail, /project\.pbxproj/, hit[0].detail);
      assert.match(hit[0].detail, /ios/, hit[0].detail);
    } finally {
      fx.cleanup();
    }
  }
});

test("REGRESSION: an existing Android project without a readable applicationId FAILs instead of SKIPping", () => {
  for (const mode of ["missing-file", "no-identifier"]) {
    const fx = makeFixture({ android: mode });
    try {
      const findings = validate({ repoRoot: fx.root });
      const hit = findings.filter((f) => f.check === "assetlinks-package");
      assert.deepEqual(hit.map((f) => f.level), ["FAIL"], `${mode}\n${render(findings)}`);
      assert.match(hit[0].detail, /build\.gradle/, hit[0].detail);
      assert.match(hit[0].detail, /android/, hit[0].detail);
    } finally {
      fx.cleanup();
    }
  }
});

test("an absent iOS/Android platform directory is the only identity SKIP", () => {
  const fx = makeFixture({ ios: "absent", android: "absent" });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(levels(findings, "aasa-bundleid"), ["SKIP"], render(findings));
    assert.deepEqual(levels(findings, "assetlinks-package"), ["SKIP"], render(findings));
    assert.match(findings.find((f) => f.check === "aasa-bundleid").detail, /platform absent/);
    assert.match(findings.find((f) => f.check === "assetlinks-package").detail, /platform absent/);
  } finally {
    fx.cleanup();
  }
});

/* ------------------------------------------------------------------ *
 * Wave 27 R4#3: assetlinks statements are allowlisted and complete.
 * ------------------------------------------------------------------ */

const statement = (packageName, { namespace = "android_app", relation = ["delegate_permission/common.handle_all_urls"], fingerprints = [CUSTOMER_CERT_FINGERPRINT] } = {}) => ({
  relation,
  target: { namespace, package_name: packageName, sha256_cert_fingerprints: fingerprints },
});

test("REGRESSION: a stray assetlinks package FAILs even when both shipped packages are valid", () => {
  const fx = makeFixture({
    assetlinks: [statement("com.burgonomics"), statement("com.burgonomics.partner", { fingerprints: [PARTNER_CERT_FINGERPRINT] }), statement("com.evil.example")],
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    const hit = findings.filter((f) => f.check === "assetlinks-package");
    assert.deepEqual(hit.map((f) => f.level), ["FAIL"], render(findings));
    assert.match(hit[0].detail, /com\.evil\.example is not a shipped app package/);
  } finally {
    fx.cleanup();
  }
});

test("REGRESSION: an allowed package with an empty or malformed fingerprint FAILs", () => {
  for (const fingerprints of [[], ["AA:BB"], ["zz".repeat(32)]]) {
    const fx = makeFixture({ assetlinks: [statement("com.burgonomics", { fingerprints })] });
    try {
      const findings = validate({ repoRoot: fx.root });
      const hit = findings.filter((f) => f.check === "assetlinks-package");
      assert.deepEqual(hit.map((f) => f.level), ["FAIL"], `${JSON.stringify(fingerprints)}\n${render(findings)}`);
      assert.match(hit[0].detail, /SHA-256 certificate fingerprint/);
    } finally {
      fx.cleanup();
    }
  }
});

test("REGRESSION: a non-android_app namespace or a missing handle_all_urls relation FAILs", () => {
  for (const options of [
    { namespace: "web" },
    { relation: ["delegate_permission/common.get_login_creds"] },
    { relation: [] },
  ]) {
    const fx = makeFixture({ assetlinks: [statement("com.burgonomics", options)] });
    try {
      const findings = validate({ repoRoot: fx.root });
      const hit = findings.filter((f) => f.check === "assetlinks-package");
      assert.deepEqual(hit.map((f) => f.level), ["FAIL"], `${JSON.stringify(options)}\n${render(findings)}`);
    } finally {
      fx.cleanup();
    }
  }
});

test("a healthy both-packages assetlinks PASSes, including plain 64-hex fingerprints", () => {
  const fx = makeFixture({
    assetlinks: [
      statement("com.burgonomics", { fingerprints: [CUSTOMER_CERT_FINGERPRINT] }),
      statement("com.burgonomics.partner", {
        fingerprints: [PARTNER_CERT_FINGERPRINT.replaceAll(":", "")],
      }),
    ],
  });
  try {
    const findings = validate({ repoRoot: fx.root });
    assert.deepEqual(findings.filter((f) => f.level === "FAIL"), [], render(findings));
    assert.deepEqual(levels(findings, "assetlinks-package"), ["PASS"], render(findings));
  } finally {
    fx.cleanup();
  }
});