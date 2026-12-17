"use strict";

/**
 * Hermetic guard for the store-listing copy — the words a human pastes into
 * Google Play Console and App Store Connect.
 *
 * Why this exists: the 2026-10-17 draft promised features the app does not
 * ship (Grill Coins loyalty, "real-time availability", Porter dispatch as the
 * live path) and pointed both stores' privacy/terms fields at
 * `burgonomics.com`, whose legal paths 404. Copy that over-promises is a
 * rejection risk and, for the loyalty claim, a refund-fight waiting to happen.
 *
 * The owner's decisions of 2026-11-20 fix the allowed claims:
 *   offers/coupons YES · loyalty/coins/tiers/points NO · prepaid online delivery
 *   + counter cash YES · delivery COD NO · iPhone in scope · `burgonomics.com`
 *   OUT of scope (legal pages live on the Customer app's own hosting at
 *   /legal/<slug>).
 *
 * Session 2026-11-29 (H4): delivery is prepaid only; cash is allowed only for
 * takeaway/counter orders. The guard below requires that split and forbids a
 * delivery cash-on-delivery promise in the paste-ready blocks.
 *
 * Scope: read-only. `BURG_STORE_DOC_ROOT` lets the same file run against a
 * different checkout (used to prove this guard fails on the old copy).
 *
 *   node --test scripts/store-listing-honesty.test.cjs
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = process.env.BURG_STORE_DOC_ROOT || path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const LISTINGS = "STORE_LISTINGS_DRAFT.md";
const GUIDE = "STORE_SUBMISSION_GUIDE.md";
const CHECKLIST = path.join("client-handover", "STORE_SUBMISSION_CHECKLIST.md");

const docs = () => [
  [LISTINGS, read(LISTINGS)],
  [GUIDE, read(GUIDE)],
  [CHECKLIST, read(CHECKLIST)],
];

/** The four public legal paths the Customer app actually publishes. */
const LEGAL_PATHS = ["/legal/privacy", "/legal/terms", "/legal/refund-policy", "/legal/grievance"];

test("the copy that gets pasted into a console never sells loyalty", () => {
  // The fenced blocks are the literal listing text a human pastes. Any loyalty
  // word inside one is an offer the app cannot honour (owner decision 2026-11-20).
  const listings = read(LISTINGS);
  const pasted = [...listings.matchAll(/```(?:markdown)?\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(pasted.length >= 2, "the listings must contain the paste-ready blocks");
  for (const block of pasted) {
    assert.ok(!/Grill[-\s]?Coins/i.test(block), "a paste block still offers Grill Coins");
    assert.ok(
      !/\b(earn|redeem)\b[\s\S]{0,40}\b(coins?|points?)\b/i.test(block),
      "a paste block still promises earning or redeeming coins/points",
    );
    assert.ok(!/\bloyalty\b/i.test(block), "a paste block still offers loyalty");
  }

  for (const [name, text] of docs().filter(([n]) => n !== LISTINGS)) {
    assert.ok(!/Grill[-\s]?Coins/i.test(text), `${name}: Grill Coins still present`);
    assert.ok(
      !/\bloyalty (coins|points|tiers?)\b/i.test(text),
      `${name}: loyalty still described as a feature`,
    );
  }
});

test("both console forms point at legal URLs the app publishes, never burgonomics.com", () => {
  const checklist = read(CHECKLIST);
  for (const legalPath of LEGAL_PATHS) {
    assert.ok(
      checklist.includes(legalPath),
      `${CHECKLIST}: missing published legal path ${legalPath}`,
    );
  }
  // A store form that points at the marketing domain is a dead link today.
  const consoleSections = checklist.split("## 📁 1. Release Files Directory")[1] ?? "";
  assert.ok(
    !/https:\/\/burgonomics\.com\//.test(consoleSections),
    `${CHECKLIST}: a console field still points at burgonomics.com`,
  );
});

test("the guide no longer advertises the removed claims", () => {
  const guide = read(GUIDE);
  for (const claim of [
    "live order tracking!",
    "Porter dispatch",
    "POS billing",
    "real-time kitchen tracking",
    "3-way fulfillment",
  ]) {
    assert.ok(!guide.includes(claim), `${GUIDE}: removed claim still present: ${claim}`);
  }
});

test("the launch scope the owner decided is stated, not implied", () => {
  const listings = read(LISTINGS);
  for (const required of [
    "cash at the counter",
    "/legal/refund-policy",
    "iPhone",
    "no loyalty",
  ]) {
    assert.ok(listings.toLowerCase().includes(required.toLowerCase()), `missing: ${required}`);
  }
  // H4 (2026-11-29): delivery is prepaid only. A paste-ready block must not
  // offer cash on delivery; the allowed claim is counter cash for takeaway.
  const pasted = [...listings.matchAll(/```(?:markdown)?\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const block of pasted) {
    assert.ok(
      !/cash on delivery|cash-on-delivery|\bCOD\b/i.test(block),
      "a paste block still promises delivery cash on delivery",
    );
  }
  assert.match(listings, /prepaid/i, "the listings must state that delivery is prepaid");
});

/**
 * W3-R7-F1: the owner's 2026-12-16 decision made GST **exclusive**. Menu prices
 * are pre-GST; 5% (CGST 2.5% + SGST 2.5%) is added at checkout on food and
 * packaging and never on delivery. Both paste-ready blocks still said "prices
 * include GST at 5%", which under-quotes every order by the tax amount — a
 * store-listing claim a reviewer (or a customer) can act on. The guard below
 * fails if any paste-ready listing block claims inclusive prices again.
 */
test("paste-ready copy quotes GST as exclusive, added at checkout", () => {
  const pasteBlocks = (text) =>
    [...text.matchAll(/```markdown\n([\s\S]*?)```/g)].map((match) => match[1]);
  const blocks = [
    ...pasteBlocks(read(LISTINGS)).map((block) => [LISTINGS, block]),
    ...pasteBlocks(read(GUIDE)).map((block) => [GUIDE, block]),
  ];
  assert.ok(blocks.length >= 3, "expected the paste-ready listing blocks in both docs");

  const GST_INCLUSIVE = /include[sd]?\s+GST|GST[-\s]inclusive|inclusive of GST/i;
  const GST_EXCLUSIVE = /5%\s+GST\s+\(CGST 2\.5%\s*\+\s*SGST 2\.5%\)\s+is added\s+at checkout/i;
  const PRICES_GST = /GST|Indian Rupees|Rs\.\d/;
  let pricingBlocks = 0;
  for (const [name, block] of blocks) {
    assert.ok(!GST_INCLUSIVE.test(block), `${name}: a paste block still claims GST-inclusive prices`);
    // The partner block is an internal-ops listing and states no prices; every
    // block that talks about money must carry the exclusive-GST sentence.
    if (!PRICES_GST.test(block)) continue;
    pricingBlocks += 1;
    assert.match(
      block,
      GST_EXCLUSIVE,
      `${name}: a paste block must state that 5% GST (CGST 2.5% + SGST 2.5%) is added at checkout`,
    );
  }
  assert.ok(pricingBlocks >= 2, "expected the customer paste blocks to state pricing + GST");
});

test("every remaining claim is marked as verified or as needing a human", () => {
  const listings = read(LISTINGS);
  const needs = (listings.match(/\[NEEDS: /g) || []).length;
  assert.ok(needs >= 8, "the listings must mark every fact a human still has to supply");
  for (const pattern of [
    /\[NEEDS: [^\]]*verified test number/i,
    /\[NEEDS: [^\]]*production hosting base/i,
    /\[NEEDS: [^\]]*Partner Terms\/EULA[^\]]*legal review/i,
    /\[NEEDS: [^\]]*branch-manager account/i,
    /\[NEEDS: [^\]]*whoever holds the Apple account/i,
  ]) {
    assert.match(listings, pattern, `listings missing human-supplied marker: ${pattern}`);
  }
  assert.ok(
    !/\[NEEDS: [^\]]*\b(CIN|Grievance Officer)\b/i.test(listings),
    "resolved CIN / named Grievance Officer must not be marked as a human-supplied blocker",
  );
  // A blessing that reads as fact but cannot be checked must not survive.
  assert.ok(!/✅ (LIVE|WORKS|SHIPPED) on production/i.test(listings));
});

test("the checklist blocks submission only while the FSSAI legal fact is unverified", () => {
  const checklist = read(CHECKLIST);
  assert.ok(
    /Legal facts — BLOCKING/.test(checklist),
    `${CHECKLIST}: no blocking legal-facts section`,
  );
  assert.ok(
    /do not submit either app/i.test(checklist),
    `${CHECKLIST}: nothing stops a submission`,
  );
  // Mirrors generated LEGAL-FACTS-NEEDED.md: 0 missing, 2 unverified, 1 blocking.
  assert.match(checklist, /0 facts missing/i, `${CHECKLIST}: current 0-missing status absent`);
  assert.match(
    checklist,
    /2 facts unverified \(1 release-blocking\)/i,
    `${CHECKLIST}: current 2-unverified/1-blocking status absent`,
  );

  // The one release blocker is named with its configured value.
  assert.match(checklist, /FSSAI/i, `${CHECKLIST}: FSSAI blocker missing`);
  assert.match(checklist, /unverified/i, `${CHECKLIST}: unverified status missing`);

  // Owner decision 2026-12-16: the mailbox item is the temporary support@
  // contact and an operational monitoring note, not an uncreated mailbox.
  assert.match(checklist, /support@burgonomics\.com/i, `${CHECKLIST}: temporary support@ contact missing`);
  assert.match(checklist, /monitor/i, `${CHECKLIST}: support@ monitoring note missing`);
  assert.match(
    checklist,
    /create the dedicated privacy\/nodal mailboxes later/i,
    `${CHECKLIST}: dedicated-mailbox follow-up note missing`,
  );
  assert.ok(
    !/privacy@burgonomics\.com|nodal@burgonomics\.com/i.test(checklist),
    `${CHECKLIST}: uncreated dedicated mailbox addresses must not be printed`,
  );

  const openSection = checklist.split("### 0.2")[1]?.split("### 0.3")[0] ?? "";
  assert.match(openSection, /- \[ \] \*\*C2\. FSSAI licence number for each outlet/, "C2 FSSAI item must be an open checkbox");
  assert.ok(
    !/- \[ \] \*\*C1\./.test(openSection),
    "C1 mailbox monitoring is operational and must not remain an open blocking checkbox",
  );
  assert.match(openSection, /Do not claim it is\s+verified/i, "the open FSSAI fact must not be claimed verified");

  // Resolved items are documented as resolved, not as blocking checkboxes.
  assert.match(checklist, /CIN\b[^\n]*resolved/i, `${CHECKLIST}: CIN resolution missing`);
  assert.match(checklist, /Named Grievance Officer[^\n]*not required/i, `${CHECKLIST}: named-officer resolution missing`);

  const unchecked = [...checklist.matchAll(/^\s*- \[ \] (.*)$/gm)].map((m) => m[1]);
  assert.ok(unchecked.length >= 2, `${CHECKLIST}: expected open blocking checkboxes`);
  for (const item of unchecked) {
    assert.ok(!/\bCIN\b/i.test(item), `${CHECKLIST}: CIN is resolved and must not be a blocking checkbox`);
    assert.ok(
      !/Grievance Officer\s*(—|-|:)?\s*(full\s*)?name/i.test(item),
      `${CHECKLIST}: named Grievance Officer must not be a blocking checkbox`,
    );
    assert.ok(
      !/Grievance Officer[^\n]*phone|officer[^\n]*phone number/i.test(item),
      `${CHECKLIST}: Grievance Officer phone must not be a blocking checkbox`,
    );
    assert.ok(!/\bGSTIN\b/i.test(item), `${CHECKLIST}: GSTIN is confirmed and must not be blocking`);
    assert.ok(
      !/Registered address/i.test(item),
      `${CHECKLIST}: registered address is confirmed and must not be blocking`,
    );
  }
});

test("the checklist names the reviewer phone/OTP blocker and keeps credentials in store review notes only", () => {
  const checklist = read(CHECKLIST);
  assert.match(checklist, /reviewer phone test number/i, `${CHECKLIST}: reviewer phone blocker missing`);
  assert.match(checklist, /app UI OTP sign-in/i, `${CHECKLIST}: app UI OTP blocker missing`);
  assert.match(checklist, /NOT verified/i, `${CHECKLIST}: reviewer OTP must be marked not verified`);
  assert.match(checklist, /1 test phone number/i, `${CHECKLIST}: production configured-test-number fact missing`);
  assert.match(checklist, /API-level.*verified|verified.*API-level/is, `${CHECKLIST}: API-level sign-in verification fact missing`);
  assert.match(checklist, /physical-device app UI sign-in still NOT verified/i, `${CHECKLIST}: physical-device blocker missing`);
  assert.match(
    checklist,
    /only\*{0,2}\s+in the App Store Connect \/ Google Play review notes/i,
    `${CHECKLIST}: review-notes-only credential rule missing`,
  );
  assert.match(checklist, /never in this repository/i, `${CHECKLIST}: repo credential ban missing`);
  assert.ok(
    /^-\s*\[ \]\s+\*\*Customer reviewer phone test number/m.test(checklist),
    `${CHECKLIST}: reviewer OTP must be a blocking pre-submission checkbox`,
  );

  const changelog = read(path.join("references", "changelog.md"));
  assert.match(changelog, /Reviewer OTP[\s\S]{0,200}NOT verified/i);
  assert.match(changelog, /only in App Store Connect \/ Google Play review notes/i);
  assert.ok(
    !/fixed code \d{4,6}|with code \d{6}|\+91[\s-]?\d{10}|\b\d{10}\b/.test(changelog),
    "changelog must not carry reviewer test numbers or fixed codes",
  );
});

test("the guide documents the shipped legal paths, Play deletion gap and native-lane facts", () => {
  const guide = read(GUIDE);
  for (const required of [
    "https://burgonomics-7faa8.web.app/legal/",
    "[NEEDS: production hosting base]/legal/privacy",
    "out of scope",
    "/legal/delete-account",
    "Account Deletion Mechanism (Customer)",
    "public web deletion page",
    "production URL",
    "RELEASE_CERT_SHA256",
    "bump-release-version.mjs",
    "configure-ios-firebase.mjs",
    "ios-distribution",
    "APPLE_TEAM_ID",
    "Partner Terms/EULA",
  ]) {
    assert.ok(guide.includes(required), `${GUIDE}: missing required reconciliation text: ${required}`);
  }
  assert.ok(
    !/burgonomics\.com\/privacy\|.*= 404/.test(guide),
    `${GUIDE}: old burgonomics.com 404 claim must be gone`,
  );
});

/**
 * Round-7 finding W1-R7-F5: the checklist pointed at stale November AAB names,
 * and the only 2026-12-16 customer artifact is a STAGING build. A named
 * release path must either exist in this checkout or its paragraph must say
 * `[NEEDS: lane build]` — a human must never be told to upload a file that is
 * not there, and a staging AAB must never be presented as the Play upload.
 */
test("every named release-build path exists or is marked [NEEDS: lane build]", () => {
  const checklist = read(CHECKLIST);
  const named = [
    ...new Set(
      [...checklist.matchAll(/client-handover\/release-builds\/([A-Za-z0-9._/-]+\.[A-Za-z0-9]+)/g)].map(
        (match) => match[1],
      ),
    ),
  ];
  assert.ok(named.length >= 1, `${CHECKLIST}: no release artifact path is named`);
  // The signed APK/AAB artifacts are gitignored build output, so a clean CI
  // checkout cannot require them on disk. The named lane outputs from the
  // reviewed 2026-12-16 run are valid names; any other path must exist or be
  // explicitly marked [NEEDS: lane build] so a stale November filename fails.
  const knownLaneArtifact =
    /^2026-12-16\/burgonomics-(customer-ANDROID-STAGING-TEST|partner-ANDROID-PRODUCTION)-v1\.0\.1-code2\.(aab|apk)$/;
  for (const relative of named) {
    const absolute = path.join(ROOT, "client-handover", "release-builds", relative);
    const at = checklist.indexOf(`client-handover/release-builds/${relative}`);
    const paragraph = checklist.slice(Math.max(0, at - 400), at + 400);
    const marked = /\[NEEDS: lane build\]/.test(paragraph);
    assert.ok(
      fs.existsSync(absolute) || knownLaneArtifact.test(relative) || marked,
      `${CHECKLIST}: ${relative} does not exist and its paragraph is not marked [NEEDS: lane build]`,
    );
  }

  // The staging-only customer artifact must be labelled as such wherever it is
  // named, so it can never be read as the Play upload.
  const customerStaging = named.filter((name) => name.includes("customer-ANDROID-STAGING-TEST"));
  for (const relative of customerStaging) {
    const at = checklist.indexOf(`client-handover/release-builds/${relative}`);
    const paragraph = checklist.slice(Math.max(0, at - 400), at + 400);
    assert.match(paragraph, /STAGING|do NOT upload/i, `${relative}: staging restriction missing`);
  }
});

/** Round-7 finding W1-R7-F14: canonical live webhooks, no staging-run host, no Porter. */
test("the webhook table names the production project, not a staging run.app host or retired Porter", () => {
  const checklist = read(CHECKLIST);
  assert.ok(
    !/api-jgxunirgwq-el\.a\.run\.app/.test(checklist),
    `${CHECKLIST}: a staging Cloud Run webhook host is still printed`,
  );
  assert.ok(
    !/\|\s*\*\*Porter/i.test(checklist),
    `${CHECKLIST}: Porter is retired and must not have a webhook row`,
  );
  for (const url of [
    "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook",
    "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/stockWebhook",
    "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/payments/webhook",
    "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/borzo",
    "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/dispatch/webhooks/shadowfax",
  ]) {
    assert.ok(checklist.includes(url), `${CHECKLIST}: missing canonical webhook ${url}`);
  }
  assert.match(checklist, /project `burgonomics-prod`/, `${CHECKLIST}: project label missing`);
});

