"use strict";

/**
 * Hermetic guard: the store privacy tables in STORE_SUBMISSION_GUIDE.md §4 must
 * match the two shipped Apple privacy manifests, per app, without mixing the
 * Customer and Partner forms.
 *
 * Ground truth XML:
 *   - burgonomics-foundation-core/ios/App/App/PrivacyInfo.xcprivacy (Customer)
 *   - burgonomics-partner/ios/App/App/PrivacyInfo.xcprivacy        (Partner)
 *
 * Scope: read-only. `BURG_STORE_DOC_ROOT` lets the same file run against another
 * checkout.
 *
 *   node --test scripts/store-privacy-parity.test.cjs
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = process.env.BURG_STORE_DOC_ROOT || path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const GUIDE = "STORE_SUBMISSION_GUIDE.md";
const CUSTOMER_MANIFEST = path.join(
  "burgonomics-foundation-core",
  "ios",
  "App",
  "App",
  "PrivacyInfo.xcprivacy",
);
const PARTNER_MANIFEST = path.join(
  "burgonomics-partner",
  "ios",
  "App",
  "App",
  "PrivacyInfo.xcprivacy",
);

/** Remove XML comments so prose examples never become parsed data. */
function stripXmlComments(xml) {
  return String(xml).replace(/<!--[\s\S]*?-->/g, "");
}

/**
 * Return the balanced <array>...</array> block that follows
 * `<key>${key}</key>` in plist text. Handles nested arrays inside the block.
 */
function arrayBlockAfterKey(xml, key) {
  const keyToken = `<key>${key}</key>`;
  const keyIndex = xml.indexOf(keyToken);
  assert.notEqual(keyIndex, -1, `manifest missing key ${key}`);
  const start = xml.indexOf("<array", keyIndex + keyToken.length);
  assert.notEqual(start, -1, `manifest key ${key} has no following <array>`);

  const tagRe = /<\/?array\s*>/g;
  tagRe.lastIndex = start;
  let depth = 0;
  let match;
  while ((match = tagRe.exec(xml))) {
    if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) return xml.slice(start, match.index + match[0].length);
    } else {
      depth += 1;
    }
  }
  assert.fail(`unbalanced <array> block for key ${key}`);
}

/** Parse NSPrivacyCollectedDataType <string> values from a manifest. */
function collectedDataTypes(manifestRelPath) {
  const xml = stripXmlComments(read(manifestRelPath));
  const block = arrayBlockAfterKey(xml, "NSPrivacyCollectedDataTypes");
  const values = new Set();
  const re =
    /<key>NSPrivacyCollectedDataType<\/key>\s*<string>([^<]+)<\/string>/g;
  for (const match of block.matchAll(re)) values.add(match[1].trim());
  return { xml, block, values: [...values].sort() };
}

/** Slice a markdown section starting at heading up to the next `---` rule. */
function sectionFromHeading(markdown, heading) {
  const start = markdown.indexOf(heading);
  assert.notEqual(start, -1, `guide missing heading: ${heading}`);
  const after = markdown.slice(start + heading.length);
  const rule = after.search(/\n---(?:\r?\n|$)/);
  const body = rule === -1 ? after : after.slice(0, rule);
  return heading + body;
}

/** Collected-data type tokens named in a markdown section. */
function tokensInSection(section) {
  const tokens = new Set();
  for (const match of section.matchAll(/NSPrivacyCollectedDataType[A-Za-z]+/g)) {
    tokens.add(match[0]);
  }
  return [...tokens].sort();
}

test("both app privacy manifests parse cleanly and disable tracking", () => {
  for (const manifest of [CUSTOMER_MANIFEST, PARTNER_MANIFEST]) {
    const { xml, values } = collectedDataTypes(manifest);
    assert.ok(values.length > 0, `${manifest}: no collected data types parsed`);
    assert.match(
      xml,
      /<key>NSPrivacyTracking<\/key>\s*<false\s*\/>/,
      `${manifest}: NSPrivacyTracking must be false`,
    );
    assert.match(
      xml,
      /<key>NSPrivacyTrackingDomains<\/key>\s*<array\s*\/>|<key>NSPrivacyTrackingDomains<\/key>\s*<array>\s*<\/array>/,
      `${manifest}: NSPrivacyTrackingDomains must be empty`,
    );
  }
  assert.equal(
    collectedDataTypes(CUSTOMER_MANIFEST).values.length,
    11,
    "Customer manifest is expected to declare 11 collected data types",
  );
  assert.equal(
    collectedDataTypes(PARTNER_MANIFEST).values.length,
    8,
    // 9 -> 8 on 2026-12-17: PreciseLocation was removed from the Partner
    // manifest (no location API in that app; the declared claim was unsupported).
    "Partner manifest is expected to declare 8 collected data types",
  );
});

test("Customer Apple privacy table covers every foundation PrivacyInfo.xcprivacy data type", () => {
  const guide = read(GUIDE);
  const section = sectionFromHeading(
    guide,
    "### Apple App Privacy Nutrition Labels — Customer app",
  );
  const manifest = collectedDataTypes(CUSTOMER_MANIFEST).values;
  const inGuide = tokensInSection(section);

  for (const value of manifest) {
    assert.ok(
      section.includes(value),
      `${GUIDE}: Customer Apple table missing manifest data type ${value}`,
    );
  }
  assert.deepEqual(
    inGuide,
    manifest,
    `${GUIDE}: Customer Apple table must list exactly the manifest's data types`,
  );
});

test("Partner Apple privacy table covers every partner PrivacyInfo.xcprivacy data type", () => {
  const guide = read(GUIDE);
  const section = sectionFromHeading(
    guide,
    "### Apple App Privacy Nutrition Labels — Partner app",
  );
  const manifest = collectedDataTypes(PARTNER_MANIFEST).values;
  const inGuide = tokensInSection(section);

  for (const value of manifest) {
    assert.ok(
      section.includes(value),
      `${GUIDE}: Partner Apple table missing manifest data type ${value}`,
    );
  }
  assert.deepEqual(
    inGuide,
    manifest,
    `${GUIDE}: Partner Apple table must list exactly the manifest's data types`,
  );
  for (const forbidden of [
    "NSPrivacyCollectedDataTypePhotosorVideos",
    "NSPrivacyCollectedDataTypeOtherDataTypes",
  ]) {
    assert.ok(
      !section.includes(forbidden),
      `${GUIDE}: Partner Apple table must not declare Customer-only type ${forbidden}`,
    );
  }
});

test("the guide keeps Customer and Partner Play Data Safety forms separate and honest", () => {
  const guide = read(GUIDE);
  const customerHeading =
    "### Google Play Data Safety Form Responses — Customer app (`com.burgonomics`)";
  const partnerHeading =
    "### Google Play Data Safety Form Responses — Partner app (`com.burgonomics.partner`)";
  assert.ok(guide.includes(customerHeading), `${GUIDE}: missing Customer Play form heading`);
  assert.ok(guide.includes(partnerHeading), `${GUIDE}: missing Partner Play form heading`);

  const partnerSection = sectionFromHeading(guide, partnerHeading);
  for (const required of [
    "staff account sign-in",
    "Staff account",
    "customer order",
    "NO",
    "NOT collected",
    "Do not add Photos & Videos to the Partner form",
    "AD_ID",
  ]) {
    assert.ok(
      partnerSection.toLowerCase().includes(required.toLowerCase()),
      `${GUIDE}: Partner Play form missing required coverage: ${required}`,
    );
  }
  assert.match(
    partnerSection,
    /Account Deletion \(Partner\)[\s\S]{0,600}\/legal\/delete-account[\s\S]{0,400}production URL/i,
    `${GUIDE}: Partner Play form must reference the shipped /legal/delete-account page and live production URL`,
  );
  assert.match(
    guide,
    /Account Deletion Mechanism \(Customer\)[\s\S]{0,700}\/legal\/delete-account[\s\S]{0,500}production URL/i,
    `${GUIDE}: Customer Play form must reference the shipped /legal/delete-account page and live production URL`,
  );
  assert.ok(
    !/web request URL requirement is NOT yet satisfied/i.test(guide),
    `${GUIDE}: stale claim that the Play deletion web page does not exist`,
  );
});

/**
 * W20-R7-F06: the Customer Play Data Safety location rows must agree with each
 * other and with STORE_LISTINGS_DRAFT.md §5. Approximate Location said
 * "Required" while Precise Location said "Optional" and the listing draft says
 * location is optional (typing an address works without the permission).
 */
test("Play Data Safety location rows are optional and agree with the listing draft", () => {
  const guide = read(GUIDE);
  const customerForm = sectionFromHeading(
    guide,
    "### Google Play Data Safety Form Responses — Customer app (`com.burgonomics`)",
  ).split("### Google Play Data Safety Form Responses — Partner app")[0];
  const rows = customerForm.split(/\r?\n/).filter((line) => line.startsWith("|"));
  for (const dataType of ["Approximate Location", "Precise Location"]) {
    const row = rows.find((line) => line.includes(`**${dataType}**`));
    assert.ok(row, `${GUIDE}: Customer Play form missing the ${dataType} row`);
    const cells = row.split("|").map((cell) => cell.trim()).filter(Boolean);
    const optionalCell = cells[cells.length - 1];
    assert.match(optionalCell, /optional/i, `${GUIDE}: ${dataType} must be Optional: ${row}`);
    assert.doesNotMatch(optionalCell, /^required\b/i, `${GUIDE}: ${dataType} is still marked Required: ${row}`);
  }

  const listings = read("STORE_LISTINGS_DRAFT.md");
  assert.match(
    listings,
    /\*\*Location \(Customer app only\):\*\*\s+optional/i,
    "the listing draft must scope location to the Customer app and say it is optional",
  );
  assert.match(
    listings.replace(/\s+/g, " "),
    /Partner app has no location permission or API/i,
    "the listing draft must state the Partner app has no location API",
  );
  assert.match(
    listings,
    /Typing an address works without it/i,
    "the listing draft must say an address can be typed without location",
  );
});

/**
 * R4-4: STORE_LISTINGS_DRAFT.md §5/§6 are the CUSTOMER app's forms. The
 * location bullet asserted the Customer manifest/Info.plist facts as shared
 * while the Partner app strips location entirely (manifest permissions
 * removed, no NSLocation key, no API), so a reviewer could paste them onto the
 * Partner form too. Both sections must name the Customer app and route the
 * Partner answers to STORE_SUBMISSION_GUIDE.md §4.
 */
const LISTINGS_DOC = "STORE_LISTINGS_DRAFT.md";
const LISTINGS_PLAY_HEADING = "## 5. Google Play — Data safety answers (Customer app)";
const LISTINGS_APPLE_HEADING = "## 6. Apple — App privacy labels (Customer app)";

/** Slice a section up to the next `---`, without asserting (fixtures stay callable). */
function sectionOrEmpty(markdown, heading) {
  const at = markdown.indexOf(heading);
  if (at === -1) return "";
  const after = markdown.slice(at + heading.length);
  const rule = after.search(/\n---(?:\r?\n|$)/);
  return heading + (rule === -1 ? after : after.slice(0, rule));
}

function listingDraftScopeProblems(text) {
  const problems = [];
  const play = sectionOrEmpty(text, LISTINGS_PLAY_HEADING);
  const apple = sectionOrEmpty(text, LISTINGS_APPLE_HEADING);
  if (!play) problems.push(`${LISTINGS_DOC}: §5 must be headed as the Customer app's Play form`);
  if (!apple) problems.push(`${LISTINGS_DOC}: §6 must be headed as the Customer app's Apple labels`);
  for (const [label, section] of [
    ["§5", play],
    ["§6", apple],
  ]) {
    if (!section) continue;
    if (!/STORE_SUBMISSION_GUIDE\.md`?\s*§4/.test(section) || !/Partner/i.test(section)) {
      problems.push(`${LISTINGS_DOC}: ${label} must route Partner answers to STORE_SUBMISSION_GUIDE.md §4`);
    }
  }
  const flatPlay = play.replace(/\s+/g, " ");
  if (play && !/\*\*Location \(Customer app[^)]*\):\*\*/.test(flatPlay)) {
    problems.push(`${LISTINGS_DOC}: the §5 location bullet must be scoped to the Customer app`);
  }
  if (play && !/Partner app has no location permission or API/i.test(flatPlay)) {
    problems.push(`${LISTINGS_DOC}: the §5 location bullet must state the Partner app has no location API`);
  }
  if (play && /Android manifest declares coarse and fine location; the iOS Info\.plist/i.test(flatPlay)) {
    problems.push(`${LISTINGS_DOC}: the §5 location bullet asserts the Customer manifest facts as shared`);
  }
  return problems;
}

test("the listing draft's Play/Apple sections are app-scoped with Partner pointers", () => {
  const listings = read(LISTINGS_DOC);
  assert.deepEqual(listingDraftScopeProblems(listings), [], listingDraftScopeProblems(listings).join("\n"));

  // Negative fixture 1: an unscoped heading must fail.
  const unscopedHeading = listings.replace(
    LISTINGS_PLAY_HEADING,
    "## 5. Google Play — Data safety answers",
  );
  assert.notEqual(unscopedHeading, listings, "the fixture must drop the Customer scope from §5");
  assert.ok(
    listingDraftScopeProblems(unscopedHeading).some((p) => /§5 must be headed/.test(p)),
    "an unscoped §5 heading must be rejected",
  );

  // Negative fixture 2: restoring the shared location claim (heading intact)
  // must fail on the app qualification, not just on the heading.
  const sharedLocation = listings.replace(
    /\*\*Location \(Customer app only\):\*\*[\s\S]*?Typing an address works without it\./,
    "**Location:** optional, only while using the app. The Android manifest declares coarse and fine location; the iOS Info.plist declares When-In-Use only. Typing an address works without it.",
  );
  assert.notEqual(sharedLocation, listings, "the fixture must restore the shared location claim");
  const problems = listingDraftScopeProblems(sharedLocation);
  assert.ok(problems.some((p) => /location bullet must be scoped/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /manifest facts as shared/.test(p)), problems.join("\n"));
});

/**
 * W24-R7-F08: the Partner listing points at the Partner app's own public
 * /privacy, /terms and /support routes on its production host. The Customer
 * legal pages describe the customer relationship; they are not a substitute for
 * the Partner policy or terms.
 */
test("the Partner store URLs use the Partner host, never the Customer legal pages", () => {
  const guide = read(GUIDE);
  const partnerHost = "https://burgonomics-partner-prod.web.app";
  for (const route of ["/privacy", "/terms", "/support"]) {
    assert.ok(guide.includes(`${partnerHost}${route}`), `${GUIDE}: missing Partner URL ${partnerHost}${route}`);
  }
  const rows = guide
    .split(/\r?\n/)
    .filter((line) => /^\|\s*\*\*(?:Support URL|Privacy Policy URL|Terms of Service URL|Refund & Cancellation URL)\*\*/.test(line));
  assert.equal(rows.length, 4, `${GUIDE}: expected the four store URL rows, found ${rows.length}`);
  for (const row of rows) {
    const partnerCell = row.split("|").map((cell) => cell.trim())[3] ?? "";
    assert.doesNotMatch(partnerCell, /burgonomics\.web\.app/, `${GUIDE}: Partner row points at the Customer host: ${row}`);
  }
  assert.match(
    guide,
    /Partner policy[^\n]*staff\/operator/i,
    `${GUIDE}: the Partner policy must be stated as covering staff/operator data`,
  );
  assert.match(
    guide,
    /Customer[\s\S]{0,20}policy and Terms are separate documents/i,
    `${GUIDE}: the Customer/Partner policy split must be stated`,
  );
});

/**
 * W31-R4: the Partner Play Data Safety table answered "Yes" for
 * Precise/approximate location while the same guide's Partner Apple section
 * (and the shipped native config) say the app has no location API: the Android
 * manifest strips COARSE/FINE location with tools:node="remove", Info.plist
 * declares no NSLocation key, package.json has no geolocation plugin, and
 * PrivacyInfo.xcprivacy removed PreciseLocation. Customer drop-off coordinates
 * are backend order data already covered by the Address/Purchase-history rows.
 */
const PARTNER_PLAY_HEADING =
  "### Google Play Data Safety Form Responses — Partner app (`com.burgonomics.partner`)";
const PARTNER_APPLE_HEADING =
  "### Apple App Privacy Nutrition Labels — Partner app (`com.burgonomics.partner`)";
const PARTNER_ANDROID_MANIFEST = path.join(
  "burgonomics-partner",
  "android",
  "app",
  "src",
  "main",
  "AndroidManifest.xml",
);

function partnerLocationProblems(guideText, manifestText) {
  const problems = [];
  const play = sectionFromHeading(guideText, PARTNER_PLAY_HEADING);
  const row = play
    .split(/\r?\n/)
    .find((line) => line.startsWith("|") && line.includes("**Precise / approximate location**"));
  if (!row) {
    problems.push(`${GUIDE}: Partner Play form is missing the location row`);
  } else {
    const answer = row.split("|").map((cell) => cell.trim()).filter(Boolean)[1] ?? "";
    if (!/^No\b/i.test(answer)) {
      problems.push(`${GUIDE}: Partner Play location must be No (no location API): ${row.trim()}`);
    }
  }

  const permissionTags = [
    ...manifestText.matchAll(/<uses-permission[^>]*ACCESS_(?:COARSE|FINE)_LOCATION[^>]*>/g),
  ].map((match) => match[0]);
  if (permissionTags.length !== 2) {
    problems.push(
      `${PARTNER_ANDROID_MANIFEST}: both COARSE and FINE location permissions must stay explicitly stripped, found ${permissionTags.length}`,
    );
  }
  for (const tag of permissionTags) {
    if (!/tools:node="remove"/.test(tag)) {
      problems.push(`${PARTNER_ANDROID_MANIFEST}: location permission is not stripped: ${tag.trim()}`);
    }
  }

  const apple = sectionFromHeading(guideText, PARTNER_APPLE_HEADING);
  if (!/no location API/i.test(apple)) {
    problems.push(`${GUIDE}: Partner Apple section must state there is no location API`);
  }
  if (!/NSPrivacyCollectedDataTypePhysicalAddress/.test(apple)) {
    problems.push(`${GUIDE}: Partner Apple section must keep Physical Address covering order coordinates`);
  }
  return problems;
}

/**
 * W35-R7-P3-6: the Customer Play Data Safety row promised "HTTPS / TLS 1.3
 * enforced" with no evidence that TLS 1.3 is enforced (Firebase Hosting
 * terminates TLS and nothing in this repo pins a TLS version), while the
 * Partner row says only "HTTPS / TLS". Both rows must make the same honest
 * claim.
 */
function transitEncryptionProblems(guideText) {
  const problems = [];
  if (/TLS\s*1\.3/i.test(guideText)) {
    problems.push(`${GUIDE}: claims TLS 1.3 enforcement with no evidence; state HTTPS / TLS only`);
  }
  const rows = guideText
    .split(/\r?\n/)
    .filter((line) => /^- \*\*Data Encryption in Transit\*\*:/.test(line));
  if (rows.length < 2) {
    problems.push(`${GUIDE}: expected both Customer and Partner Data Encryption in Transit rows`);
  }
  for (const row of rows) {
    if (!/^- \*\*Data Encryption in Transit\*\*: Yes \(HTTPS \/ TLS\)\.$/.test(row.trim())) {
      problems.push(`${GUIDE}: Data Encryption in Transit row must read "Yes (HTTPS / TLS).": ${row.trim()}`);
    }
  }
  return problems;
}

test("Data Encryption in Transit claims HTTPS/TLS only, never an unproven TLS 1.3 enforcement", () => {
  const guide = read(GUIDE);
  assert.deepEqual(transitEncryptionProblems(guide), []);

  // Negative fixture: the old TLS 1.3 claim must be rejected.
  const stale = guide.replace("Yes (HTTPS / TLS).", "Yes (HTTPS / TLS 1.3 enforced).");
  assert.notEqual(stale, guide, "fixture must restore the TLS 1.3 claim");
  const problems = transitEncryptionProblems(stale);
  assert.ok(problems.some((problem) => /TLS 1\.3/.test(problem)), problems.join("\n"));
  assert.ok(problems.some((problem) => /must read "Yes \(HTTPS \/ TLS\)\."/.test(problem)), problems.join("\n"));
});

test("the Partner Play location answer matches the stripped manifest and Partner Apple section", () => {
  const guide = read(GUIDE);
  const manifest = read(PARTNER_ANDROID_MANIFEST);
  assert.deepEqual(partnerLocationProblems(guide, manifest), []);

  // Non-vacuity: a Yes answer, an unstripped permission and a manifest with no
  // location strip each fail; the shipped text passes.
  const yesGuide = guide.replace(
    /(\| \*\*Precise \/ approximate location\*\* \| )No\b/,
    "$1Yes",
  );
  assert.notEqual(yesGuide, guide, "fixture must flip the Partner location answer");
  assert.ok(
    partnerLocationProblems(yesGuide, manifest).some((problem) => /must be No/.test(problem)),
    "a Yes Partner location answer must be rejected",
  );
  const unstrippedManifest = manifest
    .split(/\r?\n/)
    .map((line) => (line.includes("ACCESS_FINE_LOCATION") ? line.replace(' tools:node="remove"', "") : line))
    .join("\n");
  assert.notEqual(unstrippedManifest, manifest, "fixture must unstrip a location permission");
  assert.ok(
    partnerLocationProblems(guide, unstrippedManifest).some((problem) => /not stripped/.test(problem)),
    "an active location permission must be rejected",
  );
  assert.ok(
    partnerLocationProblems(guide, "").some((problem) => /must stay explicitly stripped/.test(problem)),
    "a manifest with no location strip must be rejected",
  );
});
