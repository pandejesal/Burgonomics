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
const { execFileSync } = require("node:child_process");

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

/**
 * W8-R7-F3: `references/ui_ux_spec.md` still sold "Coupons & Loyalty Rewards /
 * Redeem Grill Coins (120 pts)" at checkout and `references/rbac.md` granted the
 * customer role Grill Coins, months after the owner retired loyalty
 * (2026-11-20). Reference specs are what implementers build from, so the store
 * copy's loyalty ban applies here too; a line may name the programme only next
 * to an explicit retirement/legacy note.
 */
const REFERENCE_CLAIM_DOCS = [
  "references/ui_ux_spec.md",
  "references/rbac.md",
  "references/petpooja_pos.md",
  // W9-R7-F9: the resolved-items table still sold a "loyalty cap", self-assigning
  // "coins", a 6-tier role count and an enforced `#CC5200` accent months after
  // each was retired. `known_issues.md` is the doc operators read as current
  // truth, so it is held to the same retirement rule.
  "references/known_issues.md",
  // W13-R7-F08: the schema reference still described Grill Coins/loyalty fields
  // as live; the owner retired loyalty on 2026-11-20.
  "references/firestore_schema.md",
  // W16-R7-F14: the payments reference still named a "loyalty cap" in the
  // pricing list; loyalty was retired 2026-11-20.
  "references/razorpay_payments.md",
  // W23-R7-F03: the backend spec documented a loyalty ticket action and an
  // unlabelled `loyaltyDiscount`; both are legacy/refused.
  "references/backend_upgrade_spec.md",
];
const CLAIM_RETIREMENT_NOTE =
  /\b(retired|retirement|decommission\w*|no longer|legacy|historical|not part of|replaced by|sunset)\b/i;

function referenceLoyaltyProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/Grill[-\s]?Coins|\bloyalty\b/i.test(line)) return;
    if (CLAIM_RETIREMENT_NOTE.test(line)) return;
    problems.push(`${name}:${index + 1} presents loyalty as current: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("reference specs never sell the retired loyalty programme as current", () => {
  const problems = REFERENCE_CLAIM_DOCS.flatMap((doc) =>
    referenceLoyaltyProblems(doc, read(doc)),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  // The checkout card offers coupons only — no coins redemption row.
  const uiSpec = read("references/ui_ux_spec.md");
  const checkout = uiSpec.slice(uiSpec.indexOf("### 3.5"), uiSpec.indexOf("### 3.6"));
  assert.ok(checkout.length > 0, "checkout section missing");
  assert.match(checkout, /Coupons & Offers/, "the checkout must keep the coupons card");
  assert.ok(
    !/Redeem Grill Coins|Available: \d+ pts/i.test(checkout),
    "the checkout still offers a Grill Coins redemption row",
  );
});

test("REGRESSION: a current loyalty claim in a reference spec is rejected", () => {
  const stale = "| 3. Coupons & Loyalty Rewards |\n| - Redeem Grill Coins (Available: 120 pts = Rs.120 OFF) |";
  assert.equal(referenceLoyaltyProblems("references/fixture.md", stale).length, 2);
  assert.deepEqual(
    referenceLoyaltyProblems(
      "references/fixture.md",
      "> Retirement note: Grill Coins loyalty is retired; coupons only.",
    ),
    [],
  );
});

/**
 * W23-R7-F03: backend_upgrade_spec.md documented a ticket action
 * `loyalty_credit` (tickets.service.ts refuses it via refuseRetiredLoyalty)
 * and subtracted an unlabelled `loyaltyDiscount` from netFoodPaise, while the
 * schema marks that field LEGACY and the spec labels loyalty retired elsewhere.
 * A loyalty token in the spec must sit on - or within two lines below - a
 * retirement/legacy note.
 */
function loyaltyTokenProblems(name, text) {
  const problems = [];
  let linesSinceNote = Infinity;
  text.split(/\r?\n/).forEach((line, index) => {
    if (CLAIM_RETIREMENT_NOTE.test(line)) linesSinceNote = 0;
    else linesSinceNote += 1;
    if (!/loyalty/i.test(line)) return;
    if (CLAIM_RETIREMENT_NOTE.test(line) || linesSinceNote <= 2) return;
    problems.push(`${name}:${index + 1} names loyalty without a retirement/legacy note: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("the backend spec labels every loyalty token as legacy/refused", () => {
  const rel = "references/backend_upgrade_spec.md";
  assert.deepEqual(loyaltyTokenProblems(rel, read(rel)), []);
  // Negative fixture: an unlabelled token is rejected; the annotated shape passes.
  assert.equal(loyaltyTokenProblems("fixture.md", "const netFoodPaise = foodSubtotal - loyaltyDiscount;").length, 1);
  assert.deepEqual(
    loyaltyTokenProblems("fixture.md", "// LEGACY: loyalty retired 2026-11-20\nconst x = loyaltyDiscount;"),
    [],
  );
});

/**
 * W12-R7-F2: the pickup PIN is retired. Takeaway/dine-in counter collection
 * uses the real order reference (`orderNumber` / `shortCode`); the only
 * 4-digit secret is the DELIVERY handover OTP. A spec, factory-config or
 * stage-contract line may name the pickup PIN only beside a retirement note.
 */
const PICKUP_PIN_DOCS = [
  "references/ui_ux_spec.md",
  "references/firestore_schema.md",
  "references/demo_presentation_script.md",
  "_config/project_context.md",
  "_config/design_system.md",
  "stages/05_orders/CONTEXT.md",
  "stages/08_menu/output/launch-handoff-20261028/07-EVIDENCE-AND-WORKSPACE.md",
];
const PICKUP_PIN_RETIREMENT =
  /\b(retired|retirement|obsolete|superseded|no longer|legacy|historical|do not|never|no|not)\b|PIN-free/i;

function pickupPinProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/pickup[\s-]*(?:security\s*)?PIN|pickupPin/i.test(line)) return;
    if (PICKUP_PIN_RETIREMENT.test(line)) return;
    problems.push(`${name}:${index + 1} prescribes a pickup PIN: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("the retired pickup PIN is never prescribed as current", () => {
  const problems = PICKUP_PIN_DOCS.flatMap((doc) => pickupPinProblems(doc, read(doc)));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a current pickup-PIN requirement is rejected", () => {
  const stale =
    "2. **Takeaway**: Store pickup with 4-digit pickup security PIN and ready-for-pickup notifications.";
  assert.equal(pickupPinProblems("references/fixture.md", stale).length, 1);
  assert.deepEqual(
    pickupPinProblems("references/fixture.md", "- No pickup PIN is generated or displayed."),
    [],
  );
});

/**
 * W9-R7-F9: the resolved-items table in `references/known_issues.md` still said
 * `requireRole` supported "6-tier roles" (the canonical custom-claim set is 8
 * exact role strings), still enforced a "loyalty cap" and "coins", and still
 * named `#CC5200` as the enforced 60-30-10 accent (the shipped token is
 * `#C2410C`; `#CC5200` survives only as a ring/gradient value). The doc is the
 * current-truth reference, so those statements must be corrected, not just
 * annotated elsewhere.
 */
const KNOWN_ISSUES_ROLES = [
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
  "driver",
  "customer",
];

test("known_issues states the canonical 8 roles and the shipped accent, not the retired counts", () => {
  const doc = read("references/known_issues.md");
  for (const role of KNOWN_ISSUES_ROLES) {
    assert.ok(doc.includes(`\`${role}\``), `known_issues.md must name canonical role ${role}`);
  }
  assert.ok(/\b8\b[^\n]{0,40}roles/i.test(doc), "known_issues.md must state the 8-role count");
  const tierClaims = doc
    .split(/\r?\n/)
    .filter((line) => /\b6[- ]tier\b|\bsix[- ]tier\b/i.test(line))
    .filter((line) => !/superseded|retired|no longer|not tiers|historical/i.test(line));
  assert.deepEqual(tierClaims, [], `known_issues.md still states the superseded 6-tier role count: ${tierClaims.join("\n")}`);

  for (const line of doc.split(/\r?\n/)) {
    if (!/#CC5200|#FF6600/i.test(line)) continue;
    assert.match(
      line,
      /superseded|retired|ring|gradient|graphics-only|never text/i,
      `a legacy accent hex is presented as current: ${line.trim().slice(0, 160)}`,
    );
  }
  assert.ok(doc.includes("#C2410C"), "known_issues.md must name the shipped #C2410C accent");
});

test("REGRESSION: a current 6-tier / CC5200 claim in known_issues is rejected", () => {
  const stale = [
    "| Missing server-side authorization (RBAC) | Implemented `requireRole` supporting 6-tier roles |",
    "| Dark mode contrast drift | Enforced strict tokens (`#0A0A0A` / `#CC5200`) |",
  ].join("\n");
  assert.ok(/\b6[- ]tier\b|\bsix[- ]tier\b/i.test(stale), "the detector must see the tier count");
  const offenders = stale
    .split("\n")
    .filter((line) => /#CC5200/i.test(line))
    .filter((line) => !/superseded|retired|ring|gradient|graphics-only|never text/i.test(line));
  assert.equal(offenders.length, 1);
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
    /\[NEEDS: [^\]]*Partner Terms\/EULA[^\]]*legal review/i,
    /\[NEEDS: [^\]]*branch-manager account/i,
    /\[NEEDS: [^\]]*whoever holds the Apple account/i,
  ]) {
    assert.match(listings, pattern, `listings missing human-supplied marker: ${pattern}`);
  }
  // The production hosting base is resolved (HTTP 200 re-verified 2026-12-20),
  // so it is stated as a fact instead of a [NEEDS] marker.
  assert.ok(
    !/\[NEEDS: [^\]]*production hosting base/i.test(listings),
    "the production hosting base is resolved; the stale [NEEDS] marker must be gone",
  );
  assert.ok(
    listings.includes("https://burgonomics.web.app"),
    "the listings must state the production hosting base https://burgonomics.web.app",
  );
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

/**
 * W24-R7-F03: the base URL is resolved, but markdown wraps a sentence at ~80
 * columns, so a line-bounded regex missed "production base is pending until
 * `deploy-hosting` runs ...". Flatten first, then look for a pending-base claim.
 */
function pendingProductionBaseProblems(name, text) {
  const flat = text.replace(/\s+/g, " ");
  const problems = [];
  const patterns = [
    /production (?:hosting )?base is (?:not confirmed|unconfirmed|pending)/i,
    /prod(?:uction)?[^.]{0,60}pending `?deploy-hosting/i,
  ];
  for (const [index, pattern] of patterns.entries()) {
    if (pattern.test(flat)) problems.push(`${name}: still claims the production hosting base is pending (pattern ${index + 1})`);
  }
  return problems;
}

test("REGRESSION: a wrapped pending-base claim is rejected", () => {
  const wrapped = "production base is\npending until `deploy-hosting` runs with a real TEAM_ID";
  const problems = pendingProductionBaseProblems("fixture.md", wrapped);
  assert.ok(problems.length > 0, "the wrapped claim must be detected");
  assert.ok(problems.every((problem) => problem.includes("pending")), problems.join("\n"));
  assert.deepEqual(
    pendingProductionBaseProblems(
      "fixture.md",
      "base https://burgonomics.web.app is reachable; legal content stale, redeploy pending APPLE_TEAM_ID.",
    ),
    [],
    "a reachable-base + pending-redeploy statement is allowed",
  );
});

test("the guide documents the shipped legal paths, Play deletion gap and native-lane facts", () => {
  const guide = read(GUIDE);
  for (const required of [
    "https://burgonomics-7faa8.web.app/legal/",
    "https://burgonomics.web.app/legal/privacy",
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
  // The production hosting base is evidence-backed (HTTP 200 observed
  // 2026-12-20); no root submission doc may still carry the old [NEEDS] marker
  // or claim it is unconfirmed. W24-R7-F03: markdown wraps a sentence at ~80
  // columns, so the pending-base check reads the flattened paragraph, not lines.
  for (const [name, text] of [
    [GUIDE, guide],
    [CHECKLIST, read(CHECKLIST)],
    [LISTINGS, read(LISTINGS)],
  ]) {
    assert.ok(
      !/\[NEEDS: [^\]]*production hosting base/i.test(text),
      `${name}: the production hosting base is resolved; the stale [NEEDS] marker must be gone`,
    );
    assert.deepEqual(
      pendingProductionBaseProblems(name, text),
      [],
      `${name}: still claims the production hosting base is pending`,
    );
  }
  assert.ok(
    !/burgonomics\.com\/privacy\|.*= 404/.test(guide),
    `${GUIDE}: old burgonomics.com 404 claim must be gone`,
  );
});

test("the listings' hosting step separates the reachable base from the pending legal-content redeploy", () => {
  const listings = read(LISTINGS);
  const at = listings.indexOf("## 8. Submission sequence");
  const step3 = listings.slice(
    listings.indexOf("3. **Deploy hosting**", at),
    listings.indexOf("4. **Capture screenshots**", at),
  );
  assert.ok(step3.length > 0, `${LISTINGS}: §8 step 3 is missing`);
  const flat = step3.replace(/\s+/g, " ");
  assert.match(flat, /https:\/\/burgonomics\.web\.app/, "the step must name the reachable production base");
  assert.match(flat, /stale|redeploy/i, "the step must state that the legal content is stale and needs a redeploy");
  assert.match(flat, /APPLE_TEAM_ID/, "the step must name the owner APPLE_TEAM_ID blocker");
  assert.match(flat, /Razorpay key|deploy credentials/i, "the step must name the live Razorpay key/deploy blocker");
  assert.doesNotMatch(
    flat,
    /production base is (?:not confirmed|unconfirmed|pending)|pending until `?deploy-hosting/i,
    "the step must not contradict §9 by calling the production base pending",
  );
});

/**
 * W8-R7-F1: README.md restated the live Firebase Auth test-phone counts as
 * "staging 1 / production 0" while STORE_SUBMISSION_GUIDE.md §2 records the
 * 2026-12-17 refresh (staging 2 / production 1). A count copied into a second
 * doc is a fact that rots; the guide is the single source. The README must
 * point at §2 and state no count of its own, and the guide's table must still
 * carry the dated counts this guard was written against.
 */
test("README points at the guide for test-number counts, never restating them", () => {
  const readme = read("README.md");
  assert.match(
    readme,
    /STORE_SUBMISSION_GUIDE\.md`?\s*§2/,
    "README must point at STORE_SUBMISSION_GUIDE.md §2 for reviewer test-number facts",
  );
  const countClaim =
    /\b(?:zero|one|two|three|four|0|1|2|3|4)\b[^\n]{0,40}\btest phone numbers?\b|\btest phone numbers?\b[^\n]{0,40}\b(?:zero|one|two|three|four|0|1|2|3|4)\b/i;
  for (const line of readme.split(/\r?\n/)) {
    if (!/test phone number/i.test(line)) continue;
    assert.ok(
      !countClaim.test(line),
      `README restates a live test-phone count; the guide is the single source: ${line.trim()}`,
    );
  }

  const guide = read(GUIDE);
  const at = guide.indexOf("### Customer App Reviewer Login");
  assert.ok(at !== -1, `${GUIDE}: reviewer-login section missing`);
  const next = guide.indexOf("**All of these must be true", at);
  const section = guide.slice(at, next === -1 ? at + 2500 : next);
  assert.match(section, /\|\s*\*\*2\*\*\s*\|/, `${GUIDE}: staging test-number count (2) missing`);
  assert.match(
    section,
    /\*\*1\*\*\s*\(configured 2026-12-17\)/,
    `${GUIDE}: production test-number count (1, configured 2026-12-17) missing`,
  );
  assert.match(section, /2026-12-17/, `${GUIDE}: the refresh date must stay printed`);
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
  const currentPartnerArtifact =
    /^2026-12-17\/burgonomics-partner-ANDROID-PRODUCTION-v1\.0\.1-code3\.(aab|apk)$/;
  for (const relative of named) {
    const absolute = path.join(ROOT, "client-handover", "release-builds", relative);
    const at = checklist.indexOf(`client-handover/release-builds/${relative}`);
    const paragraph = checklist.slice(Math.max(0, at - 400), at + 400);
    const marked = /\[NEEDS: lane build\]/.test(paragraph);
    assert.ok(
      fs.existsSync(absolute) ||
        knownLaneArtifact.test(relative) ||
        currentPartnerArtifact.test(relative) ||
        marked,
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

/**
 * W5-R7-F3: the owner-info doc asked for facts that were already resolved
 * (a CIN for a partnership firm, a GSTIN/entity re-confirmation), asserted the
 * wrong legal entity, pointed at the retired Netlify function base and asked
 * for retired Porter keys. It must ask only for facts that are genuinely open,
 * against the recorded PANCHTATVA FOODS / burgonomics-prod facts.
 */
const OWNER_INFO = path.join("client-handover", "OWNER_INFO_NEEDED.md");

function ownerInfoProblems(text) {
  const problems = [];
  if (/\bCIN\b[^\n]*\b(?:supply|provide|confirm|real value|___)\b/i.test(text)) {
    problems.push("asks for a CIN (a partnership firm has none; the fact is resolved)");
  }
  if (/Burgonomics\s+Foods/i.test(text) || /\bFoodworks\b/i.test(text)) {
    problems.push("asserts the stale Burgonomics Foods/Foodworks entity instead of PANCHTATVA FOODS");
  }
  if (/snappy-splice/i.test(text)) {
    problems.push("names the stale project choice snappy-splice-9pt51 instead of burgonomics-prod");
  }
  if (/\.netlify|netlify\.app|\/netlify\/|netlify functions?/i.test(text)) {
    problems.push("points at the retired Netlify function base");
  }
  if (/\bPorter\b[^\n]*\b(?:key|keys|api key|customer id|webhook secret)\b/i.test(text)) {
    problems.push("requests retired Porter keys");
  }
  if (!/burgonomics-prod/.test(text)) {
    problems.push("does not name the production project burgonomics-prod");
  }
  return problems;
}

test("owner-info doc asks only for open facts and names the recorded entity/project", () => {
  const text = read(OWNER_INFO);
  assert.deepEqual(ownerInfoProblems(text), [], ownerInfoProblems(text).join("\n"));
  // The recorded facts are stated so nobody re-asks for them.
  for (const fact of ["PANCHTATVA FOODS", "partnership", "24ABHFP6677N1ZG", "FSSAI"]) {
    assert.ok(text.includes(fact), `${OWNER_INFO}: recorded fact missing: ${fact}`);
  }
});

test("REGRESSION: the stale owner-info shape is rejected", () => {
  const stale = [
    "**A1. CIN** — real value: ___",
    "**A5. Legal entity** — Burgonomics Foods Pvt Ltd",
    "**E1. Firebase project** — snappy-splice-9pt51",
    "**E2. Razorpay** — confirm real payments API base (now `/.netlify/functions/payments`)",
    "**E4. Porter keys** — API key / customer ID / webhook secret",
  ].join("\n");
  const problems = ownerInfoProblems(stale).join("\n");
  for (const fragment of ["CIN", "PANCHTATVA", "Netlify", "Porter", "burgonomics-prod"]) {
    assert.ok(problems.includes(fragment), `missing problem for ${fragment}: ${problems}`);
  }
});

/**
 * W23-R7-F07: once a newer dated release folder exists, an older folder's
 * README is a historical record. It must open with a SUPERSEDED marker that
 * points at the newer folder, or a human can still upload the older code2 AAB.
 */
function supersededBannerProblems(folder, readme, allFolders) {
  const newer = allFolders.filter((name) => name > folder).sort();
  if (newer.length === 0) return [];
  const head = readme.slice(0, 2000);
  if (!/\bsuperseded\b/i.test(head)) {
    return [`${folder}/README.md has no superseded banner although ${newer.join(", ")} is newer`];
  }
  if (!newer.some((name) => head.includes(`${name}/README.md`))) {
    return [`${folder}/README.md's superseded banner points at no newer release folder`];
  }
  return [];
}

/**
 * W5-R7-F4: a release folder without a tracked README leaves the SHA-256 of the
 * uploaded binary undocumented. Every `release-builds/<date>/` folder must name
 * each binary it holds with a SHA-256, and the partner upload must be the
 * current `code3` artifact from partner d5005a8, rebuilt 2026-12-20
 * (historical folder label 2026-12-17; code2 is superseded).
 */
test("every dated release-builds folder documents each artifact with a SHA-256", () => {
  const base = path.join(ROOT, "client-handover", "release-builds");
  const folders = fs
    .readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.ok(folders.length >= 2, "expected the dated release folders");

  for (const folder of folders) {
    const dir = path.join(base, folder);
    const readmePath = path.join(dir, "README.md");
    assert.ok(fs.existsSync(readmePath), `${folder}: README.md missing (hashes must be tracked)`);
    const readme = fs.readFileSync(readmePath, "utf8");
    assert.deepEqual(
      supersededBannerProblems(folder, readme, folders),
      [],
      `${folder}/README.md must carry a superseded banner pointing at the newer folder`,
    );

    // The binaries are gitignored build output, so CI only has the README. The
    // artifact list is the filenames the README documents; every one needs a
    // SHA-256 next to it, and any binary actually present must be documented.
    const documented = [...new Set([...readme.matchAll(/`([^`\s]+\.(?:aab|apk))`/gi)].map((match) => match[1]))];
    assert.ok(documented.length > 0, `${folder}/README.md documents no AAB/APK artifact`);
    for (const artifact of documented) {
      const at = readme.indexOf(artifact);
      const section = readme.slice(at, at + 400);
      assert.match(section, /\b[0-9a-f]{64}\b/i, `${folder}/README.md records no SHA-256 for ${artifact}`);
    }

    const onDisk = fs.readdirSync(dir).filter((name) => /\.(?:aab|apk)$/i.test(name));
    for (const artifact of onDisk) {
      assert.ok(documented.includes(artifact), `${folder}/README.md does not name on-disk artifact ${artifact}`);
    }
  }

  const latest = fs.readFileSync(path.join(base, "2026-12-17", "README.md"), "utf8");
  assert.match(
    latest,
    /burgonomics-partner-ANDROID-PRODUCTION-v1\.0\.1-code3\.aab/,
    "the current release README (historical 2026-12-17 folder) must document the code3 AAB",
  );
  assert.match(
    latest,
    /SHA-256:\s*`[0-9a-f]{64}`/i,
    "the code3 AAB SHA-256 must be recorded",
  );
});

test("REGRESSION: an older release README without a superseded banner fails", () => {
  const folders = ["2026-12-16", "2026-12-17"];
  assert.equal(
    supersededBannerProblems("2026-12-16", "# Android signed artifacts\n", folders).length,
    1,
    "an unmarked older folder must fail while a newer one exists",
  );
  assert.deepEqual(
    supersededBannerProblems(
      "2026-12-16",
      "> SUPERSEDED by `client-handover/release-builds/2026-12-17/README.md`\n",
      folders,
    ),
    [],
    "a banner pointing at the newer folder passes",
  );
  assert.deepEqual(
    supersededBannerProblems("2026-12-17", "# current artifacts\n", folders),
    [],
    "the newest folder needs no banner",
  );
});

test("the checklist's partner upload points at the code3 AAB (historical 2026-12-17 folder)", () => {
  const checklist = read(CHECKLIST);
  assert.match(
    checklist,
    /2026-12-17\/burgonomics-partner-ANDROID-PRODUCTION-v1\.0\.1-code3\.aab/,
    `${CHECKLIST}: partner upload must name the code3 AAB`,
  );
  assert.ok(
    !/Upload `client-handover\/release-builds\/2026-12-16\/burgonomics-partner-[^`]*`/i.test(checklist),
    `${CHECKLIST}: a superseded code2 partner AAB is still the instructed upload`,
  );
});

/**
 * W6-R7-F13: `client-handover/ANDROID_APK_HANDOVER.md` presented the
 * 2026-11-29 TESTED APK as "the final Android build" with no supersession
 * notice, so a human could still send a two-build-old APK (and a customer one
 * with no production counterpart). The page must open with a HISTORICAL banner
 * that names the current partner production build and the staging-only
 * customer build.
 */
const APK_HANDOVER = path.join("client-handover", "ANDROID_APK_HANDOVER.md");

function apkHandoverProblems(text) {
  const problems = [];
  const head = text.slice(0, 1200);
  if (!/HISTORICAL|SUPERSEDED/i.test(head)) {
    problems.push("opens without a HISTORICAL/SUPERSEDED banner");
  }
  if (!/release-builds\/2026-12-17\/burgonomics-partner-ANDROID-PRODUCTION-v1\.0\.1-code3\.aab/.test(head)) {
    problems.push("banner does not name the current partner code3 production AAB");
  }
  if (!/2026-12-16/.test(head) || !/STAGING|do NOT upload|do not upload/i.test(head)) {
    problems.push("banner does not name the 2026-12-16 customer build as staging-only / not to upload");
  }
  if (/\bfinal Android build\b|\bFINAL Android build\b/i.test(text)) {
    problems.push("still calls the 29 Nov APK 'the final Android build'");
  }
  return problems;
}

test("the 29 Nov APK handover is marked historical and points at the current builds", () => {
  const text = read(APK_HANDOVER);
  assert.deepEqual(apkHandoverProblems(text), [], apkHandoverProblems(text).join("\n"));
});

test("REGRESSION: the old unmarked 'final build' handover is rejected", () => {
  const stale = [
    "# Android APK handover — send to the Burgonomics tester",
    "",
    "## Send THIS file (tested on an Android 14 emulator)",
    "",
    "Burgonomics final Android build for your phone",
  ].join("\n");
  const problems = apkHandoverProblems(stale);
  assert.ok(problems.some((p) => /HISTORICAL/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /final Android build/.test(p)), problems.join("\n"));
});

/**
 * W13-R7-F01: production deployment state rots. `PRODUCTION_HANDOFF.md` must
 * state the dated current state (2026-12-18: old Petpooja-only `api` deployed,
 * full API not), and older docs may keep historical "not deployed" wording only
 * next to a superseded/dated marker.
 */
const DEPLOY_STATUS_DOCS = [
  "PRODUCTION_HANDOFF.md",
  "PRODUCTION_LAUNCH_INPUTS.md",
  "RELEASE_STATUS_2026-12-09.md",
  "FIX_STATUS_2026-12-08.md",
  "CEO_RELEASE_TIMELINE_2026-12-10.md",
  "THIRD_PARTY_INTEGRATION_EMAIL_REVIEW_2026-12-10.md",
  "SESSION-REPORT-20261129.md",
];
const STALE_DEPLOY_CLAIM = /\bno Functions\b|\b0 functions deployed\b|Functions still undeployed/i;
const SUPERSEDED_MARKER = /\b(superseded|historical|dated snapshot|dated \d{4}-\d{2}-\d{2})\b/i;

test("stale production-deploy claims are superseded-marked and the handoff states the dated current state", () => {
  for (const doc of DEPLOY_STATUS_DOCS) {
    const lines = read(doc).split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!STALE_DEPLOY_CLAIM.test(line)) return;
      const context = lines.slice(Math.max(0, index - 2), index + 3).join("\n");
      assert.match(
        context,
        SUPERSEDED_MARKER,
        `${doc}:${index + 1} stale deploy claim without a superseded/dated marker: ${line.trim()}`,
      );
    });
  }
  const handoff = read("PRODUCTION_HANDOFF.md");
  assert.match(handoff, /Firebase Deploy & Rules \(current state, 2026-12-18\)/);
  assert.match(handoff, /Petpooja-only `api` is deployed/);
  assert.match(handoff, /the full API is NOT deployed/);
});

/**
 * W24-R7-F07: §9 prohibited any production deploy, hosting change and
 * `git push` unconditionally while §4 recorded the Petpooja-only api, the
 * rules/indexes and the hosting base as already live. The section must state
 * the current state and scope the remaining prohibition to what is not done.
 */
test("the handoff's prohibited-actions section is scoped to what is not yet live", () => {
  const handoff = read("PRODUCTION_HANDOFF.md");
  const at = handoff.indexOf('## 9. Prohibited Actions');
  assert.notEqual(at, -1, "PRODUCTION_HANDOFF.md §9 is missing");
  const section = handoff.slice(at);
  assert.doesNotMatch(section, /DO NOT\*{0,2}\s+push local commits upstream/i, "the blanket push prohibition is stale");
  assert.match(section, /Already live[^\n]*2026-12-18\/19/i, "the section must open with the dated current state");
  assert.match(section, /Petpooja-only `api`/, "the deployed api must be named");
  assert.match(section, /legal CONTENT[\s\S]{0,120}stale|stale[\s\S]{0,120}legal CONTENT/i, "the stale legal content must be stated");
  assert.match(section, /redeploy/i, "the pending legal-content redeploy must be named");
  assert.doesNotMatch(section, /Under no circumstances[\s\S]{0,200}deploy Cloud Functions, Firestore rules, or hosting/i, "the unconditional deploy ban is back");
});

/**
 * W13-R7-F02: Petpooja callbacks are unsigned static bearer tokens compared
 * timing-safely, not HMAC-signed. Razorpay (and dispatch providers) own HMAC.
 */
test("root agent docs never claim Petpooja webhooks are HMAC-signed", () => {
  for (const doc of ["AGENTS.md", "GEMINI.md"]) {
    read(doc).split(/\r?\n/).forEach((line, index) => {
      if (!/HMAC/i.test(line) || !/Petpooja/i.test(line)) return;
      assert.match(
        line,
        /\b(?:not|no|never|unsigned|bearer)\b/i,
        `${doc}:${index + 1} unqualified HMAC claim for Petpooja: ${line.trim()}`,
      );
    });
  }
});

/**
 * W13-R7-F03: the outlet binding is `branch_secrets/{branchId}` (both fields);
 * `branches/{id}.petpooja.*` is legacy and suppressed under strict mode.
 */
const OUTLET_BINDING_DOCS = [
  GUIDE,
  "references/petpooja_save_order_api.md",
  "references/petpooja_pos.md",
  // W14-R7-F16: the release guide taught the legacy fallback without saying
  // strict mode suppresses it in production.
  "RELEASE_AND_INTEGRATION_GUIDE.md",
];

test("outlet-binding docs name branch_secrets as canonical and mark branches.petpooja.* legacy", () => {
  for (const doc of OUTLET_BINDING_DOCS) {
    const text = read(doc);
    assert.match(text, /branch_secrets\/\{branchId\}/, `${doc}: canonical branch_secrets binding missing`);
    // A "legacy" label alone is not enough: production runs strict mode, which
    // stops the fallback from being read at all.
    assert.match(text, /BRANCH_SECRETS_STRICT=true/, `${doc}: strict-mode suppression missing`);
    text.split(/\r?\n/).forEach((line, index) => {
      if (!/branches\/\{[^}]+\}\.petpooja/i.test(line)) return;
      assert.match(
        line,
        /legacy|superseded|historical|never implemented|strict/i,
        `${doc}:${index + 1} branches.petpooja.* taught as current: ${line.trim().slice(0, 160)}`,
      );
    });
  }
});

/**
 * W13-R7-F04: menu sync is Petpooja notifying us to re-pull the outlet menu.
 * There is no outbound push_menu route; numeric POS item IDs are still needed
 * for KOT mapping while accepted residual §17 is open.
 */
const WHATSAPP = path.join("client-handover", "FINAL_WHATSAPP_MESSAGE.md");

test("the WhatsApp ask describes menu pull, not a menu push, and still asks for item IDs", () => {
  const text = read(WHATSAPP);
  const petpooja = text.slice(text.indexOf("2. Petpooja"), text.indexOf("3. Apple"));
  assert.ok(petpooja.length > 0, `${WHATSAPP}: Petpooja section missing`);
  assert.ok(
    !/we push (?:your|the) menu/i.test(petpooja),
    `${WHATSAPP}: claims we push our catalogue into the Petpooja menu`,
  );
  assert.ok(
    !/do(?: not|n't) need[^\n]*(?:numeric )?item ids?/i.test(petpooja),
    `${WHATSAPP}: waives the numeric item IDs`,
  );
  assert.match(petpooja, /re-?pull/i, `${WHATSAPP}: must say we re-pull the outlet menu`);
  assert.match(petpooja, /numeric Petpooja item IDs/i, `${WHATSAPP}: must still ask for numeric item IDs`);
});

/**
 * W13-R7-F06: client-handover must never print a staging Cloud Run host, and
 * the old ISP IP may appear only as historical context. W14-R7-F07 extends the
 * rule to the store-submission guide, whose 2026-10-09 log printed the old
 * laptop IP as the whitelist address (production egress is the static
 * 34.180.60.7).
 */
function hostAndIpProblems(rel, text) {
  const problems = [];
  if (/\.run\.app\b/.test(text)) {
    problems.push(`${rel}: prints a Cloud Run host; production hosts are cloudfunctions.net`);
  }
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/103\.250\.137\.67/.test(line)) return;
    if (!/historical|superseded|do not send|obsolete|previous/i.test(line)) {
      problems.push(`${rel}:${index + 1} old ISP IP presented as current: ${line.trim().slice(0, 160)}`);
    }
  });
  return problems;
}

test("client-handover and the submission guide never print a Cloud Run host or an old ISP IP as current", () => {
  const dir = path.join(ROOT, "client-handover");
  const markdown = [];
  const walk = (absolute) => {
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const child = path.join(absolute, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith(".md")) markdown.push(child);
    }
  };
  walk(dir);
  assert.ok(markdown.length >= 5, "expected the client-handover markdown set");
  const problems = [];
  for (const file of markdown) {
    problems.push(...hostAndIpProblems(path.relative(ROOT, file), fs.readFileSync(file, "utf8")));
  }
  problems.push(...hostAndIpProblems(GUIDE, read(GUIDE)));
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(read(GUIDE), /34\.180\.60\.7/, "the guide must point at the production static egress");
});

/**
 * W13-R7-F14 (extended by W19-R7-F03 to the submission checklist):
 * `1072XXXXXXXXXX` IS the mask, so a doc that prints it may not also call it
 * "not printed" — say it is not rendered on customer pages.
 */
const FSSAI_MASK_DOCS = [GUIDE, path.join("references", "changelog.md"), OWNER_INFO, CHECKLIST];

function fssaiMaskProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/1072X{6,}/i.test(line)) return;
    if (/not printed/i.test(line)) {
      problems.push(`${name}:${index + 1} prints the mask while calling it 'not printed'`);
    } else if (!/mask/i.test(line)) {
      problems.push(`${name}:${index + 1} must describe 1072XXXXXXXXXX as a mask`);
    }
  });
  return problems;
}

test("the masked FSSAI constant is never described as 'not printed' while printed", () => {
  const problems = FSSAI_MASK_DOCS.flatMap((doc) => fssaiMaskProblems(doc, read(doc)));
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.equal(
    fssaiMaskProblems("fixture.md", "the masked 1072XXXXXXXXXX constant is not printed").length,
    1,
    "a line that prints the mask while calling it 'not printed' must be rejected",
  );
});

/**
 * W19-R7-F04/F05: numeric `§` citations into STORE_SUBMISSION_GUIDE.md must
 * resolve to a real heading. The workflow and the release-secret gate used to
 * cite line-ish numbers that pointed at nothing; the D1 finding is §10.1 and
 * the release-secret contract is §5 Step 1.
 */
function guideSectionNumbers(text) {
  const numbers = new Set();
  for (const line of text.split(/\r?\n/)) {
    const heading = /^#{1,4}\s+(.+)$/.exec(line);
    if (!heading) continue;
    const number = /^\D*?(\d+(?:\.\d+)*)(?:\.|\s|$)/.exec(heading[1])?.[1];
    if (number) numbers.add(number);
  }
  return numbers;
}

test("numeric STORE_SUBMISSION_GUIDE.md citations resolve to real headings", () => {
  const headings = guideSectionNumbers(read(GUIDE));
  assert.ok(headings.has("5"), "expected the native release section §5");
  assert.ok(headings.has("10.1"), "expected the Phase 4 D1 finding §10.1");
  const files = [
    ".github/workflows/android-release-aab.yml",
    "scripts/release/check-release-secrets.mjs",
    "scripts/store-privacy-parity.test.cjs",
    "scripts/store-listing-honesty.test.cjs",
    "KEYS_REQUEST_FOR_BURGONOMICS.txt",
  ];
  const problems = [];
  for (const file of files) {
    for (const match of read(file).matchAll(/STORE_SUBMISSION_GUIDE\.md\s*§\s*(\d+(?:\.\d+)*)/g)) {
      if (!headings.has(match[1])) {
        problems.push(`${file}: STORE_SUBMISSION_GUIDE.md §${match[1]} does not resolve to a heading`);
      }
    }
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W16-R7-F13/F14: per-order Route transfers and the flat monthly franchise fee
 * are retired (2026-11-30), and loyalty was retired 2026-11-20. Reversal
 * bullets survive only as refund-identity evidence with a legacy/no-op marker,
 * and retired commercial terms must never read as current.
 */
const ROUTE_RETIREMENT = /\b(?:legacy|no-op|retired|retirement|historical|superseded)\b/i;

test("transfer-reversal bullets are marked legacy/no-op now that Route is retired", () => {
  const doc = read("references/razorpay_payments.md");
  const start = doc.indexOf("## 4. Refunds & Transfer Reversal");
  const end = doc.indexOf("## 5.", start);
  assert.ok(start !== -1 && end !== -1, "the refunds section is missing");
  doc
    .slice(start, end)
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (/^#/.test(line)) return;
      if (!/reverse_all|transfer[- ]reversal|reversals?/i.test(line)) return;
      assert.match(line, ROUTE_RETIREMENT, `§4 line ${index + 1} presents a transfer reversal as live: ${line.trim().slice(0, 160)}`);
    });
  assert.match(doc, /only when a transfer (?:actually )?exists/i);
  const banner = doc.slice(0, doc.indexOf("---"));
  assert.match(banner, /transfer-reversal[^\n]{0,140}(?:legacy|no-op|retired)/i, "the banner must cover the reversal bullets");
});

const RETIRED_COMMERCIAL_FACTS = [
  [/\bloyalty\s+cap\b/i, "loyalty cap"],
  [/flat\s+₹?2,000|₹2,000\s*\/?\s*branch\s*\/?\s*month/i, "flat ₹2,000/branch/month franchise fee"],
];
const COMMERCIAL_RETIREMENT =
  /\b(?:retired|retirement|no longer|legacy|historical|superseded|replaced by)\b/i;

function retiredCommercialProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const [pattern, label] of RETIRED_COMMERCIAL_FACTS) {
      if (!pattern.test(line) || COMMERCIAL_RETIREMENT.test(line)) continue;
      problems.push(`${name}:${index + 1} presents the retired ${label} as current: ${line.trim().slice(0, 160)}`);
    }
  });
  return problems;
}

test("retired commercial facts are never presented as current", () => {
  const problems = ["references/razorpay_payments.md", "STORE_LISTINGS_DRAFT.md"].flatMap((doc) =>
    retiredCommercialProblems(doc, read(doc)),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.equal(retiredCommercialProblems("fixture.md", "Franchise money: flat ₹2,000/branch/month").length, 1);
  assert.deepEqual(
    retiredCommercialProblems("fixture.md", "Franchise money: flat ₹2,000/branch/month (retired 2026-11-30)"),
    [],
  );
});

/**
 * W17-R7-F07: the listing said invoices are kept "8 years per GST law". The
 * shipped legal copy says 8 years is OUR retention policy and GST law requires
 * at least 6 years (72 months) from the due date for the annual return.
 */
test("the invoice-retention line states our policy and the GST minimum, never 'per GST law'", () => {
  const listings = read(LISTINGS);
  const at = listings.indexOf("Order invoices are retained");
  assert.notEqual(at, -1, "the invoice-retention sentence is missing");
  const sentence = listings.slice(at, at + 400).replace(/\s+/g, " ");
  assert.doesNotMatch(sentence, /8 years per GST law|per GST law/i, "the 8-year period is presented as the statutory one");
  assert.match(sentence, /own retention policy/i, "the 8-year period must be attributed to our own policy");
  assert.match(sentence, /at least 6 years/i, "the GST statutory minimum must be stated");
  assert.match(sentence, /anonymised/i, "the anonymisation step must stay");
});

/**
 * W17-R4-04: the current partner artifacts were rebuilt on 20 December 2026
 * from partner d5005a8 (committed 2026-12-20). The `2026-12-17/` folder label
 * is historical (versionCode 3 was rebuilt repeatedly; SHA-256 is identity).
 */
const STALE_BUILD_DATE =
  /(?:\bbuilt|\brebuilt|\bdated|artifacts? reviewed)[^\n]{0,80}\b17 December 2026\b|2026-12-17[^\n]{0,40}\bsigned local build\b/i;
const FOLDER_LABEL_NOTE = /folder|historical|label/i;

test("client-handover never dates the current partner artifacts 17 December 2026", () => {
  const readme = read(path.join("client-handover", "release-builds", "2026-12-17", "README.md"));
  assert.match(readme, /rebuilt 20 December 2026/i, "the current build date must be 20 December 2026");
  assert.match(readme, /d5005a8/, "the source commit must stay pinned");
  assert.match(
    readme,
    /folder label[\s\S]{0,160}historical|historical[\s\S]{0,160}folder label/i,
    "the folder-label history must be explained",
  );
  for (const hash of [
    "6abadfbc6688137c61f872b48fc217e8ddc25e597551ad6ebeb46a5be01afff2",
    "f77a3b90c534152200e73de8b786bdc7d2e4b15f41b42b1f088776f19b43402e",
  ]) {
    assert.ok(readme.includes(hash), `the README must keep the pinned SHA-256 ${hash}`);
  }
  assert.match(readme, /27,963,841 bytes/);
  assert.match(readme, /28,411,415 bytes/);

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith(".md")) files.push(child);
    }
  };
  walk(path.join(ROOT, "client-handover"));
  assert.ok(files.length >= 5, "expected the client-handover markdown set");
  const problems = [];
  for (const file of files) {
    fs.readFileSync(file, "utf8")
      .split(/\r?\n/)
      .forEach((line, index) => {
        if (!STALE_BUILD_DATE.test(line)) return;
        if (FOLDER_LABEL_NOTE.test(line)) return;
        problems.push(
          `${path.relative(ROOT, file)}:${index + 1} dates the current artifacts before their source commit: ${line.trim().slice(0, 160)}`,
        );
      });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W18-R4-04 / W19-R7-F02: FINAL_WHATSAPP_MESSAGE.md said "Status as of
 * 2026-12-18" while its paste block said the partner build was rebuilt
 * 19 December 2026, and STORE_SUBMISSION_CHECKLIST.md said "last reviewed
 * 2026-12-17" above an artifact rebuilt 2026-12-20. A status/review date may
 * never predate the artifact it describes.
 */
const STATUS_DATE = /(?:Status as of|last reviewed)\s+(\d{4}-\d{2}-\d{2})/i;
const REBUILD_DATE = /rebuilt (?:(\d{1,2}) December (\d{4})|(\d{4})-(\d{2})-(\d{2}))/;

function rebuildDateOf(text) {
  const match = REBUILD_DATE.exec(text);
  if (!match) return null;
  if (match[1]) return `${match[2]}-12-${match[1].padStart(2, "0")}`;
  return `${match[3]}-${match[4]}-${match[5]}`;
}

function statusBeforeRebuildProblems(text) {
  const status = STATUS_DATE.exec(text)?.[1];
  const rebuildDate = rebuildDateOf(text);
  if (!status || !rebuildDate) return [];
  if (status >= rebuildDate) return [];
  return [`status date ${status} predates the ${rebuildDate} rebuild`];
}

test("client-handover never dates a status/review page before its rebuild", () => {
  for (const doc of [path.join("client-handover", "FINAL_WHATSAPP_MESSAGE.md"), CHECKLIST]) {
    const text = read(doc);
    assert.match(text, STATUS_DATE, `${doc}: the status/review date must stay stated`);
    assert.match(text, REBUILD_DATE, `${doc}: the rebuild date must stay stated`);
    assert.deepEqual(statusBeforeRebuildProblems(text), [], `${doc}: ${statusBeforeRebuildProblems(text).join("\n")}`);
  }
  const message = read(path.join("client-handover", "FINAL_WHATSAPP_MESSAGE.md"));
  assert.equal(
    statusBeforeRebuildProblems(message.replace(/Status as of \d{4}-\d{2}-\d{2}/, "Status as of 2026-12-18")).length,
    1,
    "a status date earlier than the rebuild must be rejected",
  );
  // Regression fixture: the checklist dated 2026-12-17 against the 2026-12-20 rebuild.
  const staleChecklist = read(CHECKLIST).replace(/(last reviewed)\s+\d{4}-\d{2}-\d{2}/i, "$1 2026-12-17");
  assert.equal(
    statusBeforeRebuildProblems(staleChecklist).length,
    1,
    "a checklist review date earlier than the rebuild must be rejected",
  );
});

/**
 * W20-R7-F05: the production host is not a full live API. Only the Petpooja-only
 * `api` is deployed (2026-12-18), so the checklist must qualify the host and the
 * webhook table instead of presenting every webhook as registerable now.
 */
test("the checklist qualifies the production host as Petpooja-only and gates the other webhooks", () => {
  const checklist = read(CHECKLIST);
  assert.ok(
    !/\*\*Live Firebase Backend\*\*/.test(checklist),
    `${CHECKLIST}: calls the production host a live backend`,
  );
  assert.match(checklist, /Petpooja-only `api`/, `${CHECKLIST}: the Petpooja-only deploy state must be named`);
  assert.match(checklist, /as of 2026-12-18/, `${CHECKLIST}: the dated deploy state must stay`);
  const webhookSection = checklist.split("## 🌐 2. Webhook URLs to Register in Partner Portals")[1] ?? "";
  assert.match(
    webhookSection,
    /after the full API rollout/i,
    `${CHECKLIST}: the non-Petpooja webhooks must be gated on the full rollout`,
  );
});

/**
 * W21-R7-F01: references/petpooja_pos.md:46/:62 (and P4 at :20) still said the
 * menu fetch and stock webhook use a branch's stored appKey/accessToken, while
 * §1 (server env vars, no per-branch credential storage) and §5 (inbound
 * bearer token via verifyPetpoojaAuth) say otherwise. Credentials are server
 * env vars; inbound callbacks are authenticated by the vendor bearer token.
 */
function branchCredentialProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/\b(?:branch|outlet|per-branch)\b/i.test(line)) return;
    if (!/\b(?:stored|storage)\b/i.test(line)) return;
    if (!/\b(?:appKeys?|app_key|accessTokens?|access_token|credentials?)\b/i.test(line)) return;
    if (/\b(?:never|not|no|superseded|historical|legacy)\b/i.test(line)) return;
    problems.push(`${name}:${index + 1} attributes credentials to branch storage: ${line.trim().slice(0, 160)}`);
  });
  return problems;
}

// W22-R7-F03: firebase_security.md §2 described the per-branch credential model
// too; the Petpooja app key/secret/access token are server env vars and inbound
// callbacks use the vendor bearer token, so the guard covers both references.
const BRANCH_CREDENTIAL_DOCS = ["references/petpooja_pos.md", "references/firebase_security.md"];

test("the Petpooja references never say branch-stored credentials authenticate or sync", () => {
  for (const rel of BRANCH_CREDENTIAL_DOCS) {
    const doc = read(rel);
    assert.deepEqual(branchCredentialProblems(rel, doc), [], branchCredentialProblems(rel, doc).join("\n"));
  }
  const doc = read("references/petpooja_pos.md");
  // Positive control: the current truth stays stated.
  assert.match(doc, /server env/i, "the server-env credential source must stay stated");
  assert.match(doc, /PETPOOJA_WEBHOOK_TOKENS/);
  assert.match(doc, /PETPOOJA_WEBHOOK_SECRET/);
  // The old shape fails; a retirement note keeps a historical mention legal.
  assert.equal(
    branchCredentialProblems(
      "references/firebase_security.md",
      "Fetches the menu using that branch's stored credentials (appKey/accessToken).",
    ).length,
    1,
  );
  assert.equal(
    branchCredentialProblems(
      "references/firebase_security.md",
      "Superseded: branch-stored appKey/accessToken was never implemented.",
    ).length,
    0,
  );
});

/**
 * W21-R7-F03: PRODUCTION_LAUNCH_INPUTS.md listed five live webhook URLs while
 * the submission checklist registers six (the Petpooja menu-sync endpoint was
 * missing), and it asked for Borzo/Shadowfax registration unconditionally even
 * though both are contract-gated. The two lists are one contract now.
 */
test("the launch-inputs webhook list matches the submission checklist and keeps dispatch contract-gated", () => {
  const launch = read("PRODUCTION_LAUNCH_INPUTS.md");
  const section = launch.split("### Live webhook URLs to register")[1]?.split(/\n## /)[0] ?? "";
  assert.ok(section.trim().length > 0, "the live webhook section is missing");
  const checklist = read(CHECKLIST);
  const table = checklist.split("## 🌐 2. Webhook URLs to Register in Partner Portals")[1]?.split(/\n## /)[0] ?? "";
  const urls = (text) =>
    new Set(
      [...text.matchAll(/https:\/\/asia-south1-burgonomics-prod\.cloudfunctions\.net\/api\/[A-Za-z0-9/_-]+/g)].map(
        (match) => match[0],
      ),
    );
  const launchUrls = urls(section);
  const checklistUrls = urls(table);
  assert.ok(checklistUrls.size >= 6, `expected the six checklist webhook URLs, found ${checklistUrls.size}`);
  assert.deepEqual([...launchUrls].sort(), [...checklistUrls].sort());

  const contextFor = (label) => {
    const lines = section.split(/\r?\n/);
    const at = lines.findIndex((line) => line.includes(label));
    return at === -1 ? "" : lines.slice(at, at + 2).join("\n");
  };
  assert.match(contextFor("menu-sync"), /petpooja\/menu-sync/, "the menu-sync webhook must be listed");
  assert.match(contextFor("Borzo"), /contract/i, "Borzo must stay contract-gated");
  assert.match(contextFor("Shadowfax"), /SHADOWFAX_CONTRACT_VERIFIED/, "Shadowfax must require the contract flag");
});

/**
 * W21-R7-F04: the customer reviewer note said the build is connected to the
 * rehearsal environment with test-mode payments and "no money moves" without
 * saying that is only true of the staging rehearsal build. The production
 * build submitted to a store uses the live Razorpay gateway, so an
 * unconditional note misdescribes it.
 */
const REVIEWER_NOTE_DOCS = [GUIDE, "RELEASE_AND_INTEGRATION_GUIDE.md", CHECKLIST];

function reviewerNoteProblems(name, text) {
  const problems = [];
  // Blockquote markers sit between wrapped words; drop them before matching.
  const readable = text.replace(/^\s*>\s?/gm, "");
  const occurrences = [...readable.matchAll(/no money moves/gi)];
  if (occurrences.length === 0) problems.push(`${name}: the test-mode disclaimer is missing`);
  for (const match of occurrences) {
    const context = readable.slice(Math.max(0, match.index - 500), match.index + 250).replace(/\s+/g, " ");
    if (!/staging rehearsal build/i.test(context)) {
      problems.push(`${name}: a "no money moves" note does not name the staging rehearsal build`);
    }
    if (!/do NOT use (?:this note|it)[\s\S]{0,25}?for a production build/i.test(context)) {
      problems.push(`${name}: a "no money moves" note does not warn against the production build`);
    }
  }
  const flat = readable.replace(/\s+/g, " ");
  if (!/connected to our production environment/i.test(flat)) {
    problems.push(`${name}: the production-build variant is missing`);
  }
  if (!/live gateway/i.test(flat)) problems.push(`${name}: the live-gateway payment variant is missing`);
  return problems;
}

test("reviewer notes separate the staging rehearsal build from the production build", () => {
  for (const doc of REVIEWER_NOTE_DOCS) {
    const text = read(doc);
    assert.deepEqual(reviewerNoteProblems(doc, text), [], reviewerNoteProblems(doc, text).join("\n"));
  }
  // Negative fixture: the old unconditional note is rejected.
  const stale = read(GUIDE).replace(/staging rehearsal build/gi, "build");
  assert.ok(reviewerNoteProblems("fixture.md", stale).length > 0, "an unconditional note must fail");
});

/**
 * W21-R4-03: the partner release README records the signing-certificate
 * fingerprint in colon and 64-hex form, but nothing pinned its value: a
 * rebuild signed with another key could update the README and stay green.
 */
const PARTNER_SIGNING_CERT_SHA256 =
  "25C963BCE46F15A40B2DD634886F8325BAD434328F8CCCA7836873628EC3CFD7";
const normalizeFingerprint = (value) => String(value).replace(/[^0-9a-f]/gi, "").toUpperCase();

function certFingerprintProblems(text, expected = PARTNER_SIGNING_CERT_SHA256) {
  const problems = [];
  const colon = [...text.matchAll(/(?:[0-9A-F]{2}:){31}[0-9A-F]{2}/gi)].map((match) =>
    normalizeFingerprint(match[0]),
  );
  const hex = [...text.replace(/\r?\n/g, " ").matchAll(/Signing certificate SHA-256:\s*`?([0-9A-F]{64})`?/gi)].map(
    (match) => normalizeFingerprint(match[1]),
  );
  if (colon.length === 0) problems.push("no colon-form certificate fingerprint");
  if (hex.length === 0) problems.push("no 64-hex signing-certificate fingerprint");
  for (const value of [...colon, ...hex]) {
    if (value !== expected) {
      problems.push(`certificate fingerprint ${value.slice(0, 8)}… does not match the pinned release certificate`);
    }
  }
  return problems;
}

test("the partner release certificate fingerprint is pinned in the release README", () => {
  const readme = read(path.join("client-handover", "release-builds", "2026-12-17", "README.md"));
  assert.deepEqual(certFingerprintProblems(readme), []);

  const assetlinksRel = path.join("burgonomics-partner", "public", ".well-known", "assetlinks.json");
  if (fs.existsSync(path.join(ROOT, assetlinksRel))) {
    const fingerprints = JSON.parse(read(assetlinksRel))
      .flatMap((entry) => entry.target?.sha256_cert_fingerprints ?? [])
      .map(normalizeFingerprint);
    assert.ok(
      fingerprints.includes(PARTNER_SIGNING_CERT_SHA256),
      "the shipped assetlinks.json must carry the release certificate",
    );
  }

  // Negative fixtures: one mutated hex digit in either form must fail.
  const mutatedHex = readme.replace(
    "25C963BCE46F15A40B2DD634886F8325BAD434328F8CCCA7836873628EC3CFD7",
    "25C963BCE46F15A40B2DD634886F8325BAD434328F8CCCA7836873628EC3CFD6",
  );
  assert.notEqual(mutatedHex, readme, "the fixture must mutate the 64-hex fingerprint");
  assert.ok(certFingerprintProblems(mutatedHex).length > 0, "a mutated 64-hex fingerprint must fail");
  const mutatedColon = readme.replace("25:C9:63:BC", "25:C9:63:BD");
  assert.notEqual(mutatedColon, readme, "the fixture must mutate the colon-form fingerprint");
  assert.ok(certFingerprintProblems(mutatedColon).length > 0, "a mutated colon fingerprint must fail");
});

/**
 * W24-R7-F08: the Partner app owns its own public /privacy, /terms and /support
 * routes on https://burgonomics-partner-prod.web.app. The submission table used
 * to point the Partner rows at the Customer legal pages, which describe the
 * customer relationship, not staff/operator data.
 */
const PARTNER_HOST = "https://burgonomics-partner-prod.web.app";

test("the Partner store fields point at the Partner host, never the Customer legal pages", () => {
  const guide = read(GUIDE);
  const rows = guide
    .split(/\r?\n/)
    .filter((line) => /^\|\s*\*\*(?:Support URL|Privacy Policy URL|Terms of Service URL|Refund & Cancellation URL)\*\*/.test(line));
  assert.equal(rows.length, 4, `expected the four URL rows, found ${rows.length}`);
  for (const row of rows) {
    const cells = row.split("|").map((cell) => cell.trim());
    const label = cells[1];
    const partnerCell = cells[3] ?? "";
    assert.ok(partnerCell.includes(PARTNER_HOST), `${label}: Partner cell must use ${PARTNER_HOST}: ${partnerCell}`);
    assert.ok(
      !/burgonomics\.web\.app/.test(partnerCell),
      `${label}: Partner cell points at a Customer URL: ${partnerCell}`,
    );
  }

  const listings = read(LISTINGS);
  for (const route of ["/privacy", "/terms", "/support"]) {
    assert.ok(listings.includes(`${PARTNER_HOST}${route}`), `${LISTINGS}: missing Partner URL ${PARTNER_HOST}${route}`);
  }

  // The Partner app really owns those routes (read-only check when checked out).
  const appTsx = path.join(ROOT, "burgonomics-partner", "src", "App.tsx");
  if (fs.existsSync(appTsx)) {
    const app = fs.readFileSync(appTsx, "utf8");
    for (const route of ["/privacy", "/terms", "/support"]) {
      assert.ok(app.includes(`path="${route}"`), `partner App.tsx no longer routes ${route}; update the store URLs`);
    }
  }
});

/**
 * W28-R7-F1: the screenshot set named for upload is not upload evidence. The
 * six partner "page" PNGs are byte-identical Operator Authentication login
 * screens, the customer order-tracking shot is a login screen and home still
 * shows the retired loyalty chip; all were captured guest/demo on 2026-09-25/26.
 * Real re-capture needs authenticated production credentials (owner-blocked),
 * so the docs must say unverified and a guard must stop them from drifting back
 * to "upload these".
 */
const SCREENS_README = path.join("client-handover", "screens", "README.md");
const SCREENSHOT_RECAPTURE_MARKER = /\[NEEDS:[^\]]*(?:authenticated|re-?capture)/i;
const SCREENSHOT_READY_CLAIM =
  /\bupload-ready\b|\bready (?:to|for) upload\b|\b\d+\s+high-res\b|\b(?:is|are|all)\s+verified\b/i;

/** A negated readiness phrase ("NOT upload-ready") is honest, not a claim. */
function stripNegatedReadiness(line) {
  return line.replace(/\b(?:not|never|no longer)\s+(?:yet\s+)?(?:upload-ready|ready (?:to|for) upload|verified)\b/gi, "");
}

function screenshotReadinessProblems(name, text) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!/screenshot/i.test(line)) return;
    const context = lines.slice(index, index + 3).join("\n");
    if (/^\s*[-*]\s*\[x\]/i.test(line)) {
      problems.push(`${name}:${index + 1} ticks a screenshot item as done while the set is unverified: ${line.trim().slice(0, 140)}`);
    }
    if (SCREENSHOT_READY_CLAIM.test(stripNegatedReadiness(line))) {
      problems.push(`${name}:${index + 1} claims screenshots are ready/verified: ${line.trim().slice(0, 140)}`);
    }
    if (
      /client-handover[\\/]screens[\\/]/i.test(line) &&
      !SCREENSHOT_RECAPTURE_MARKER.test(context)
    ) {
      problems.push(`${name}:${index + 1} names store screenshots for upload without a re-capture marker: ${line.trim().slice(0, 140)}`);
    }
  });
  return problems;
}

test("screenshots are never presented as upload-ready while the screens README marks them unverified", () => {
  const screensReadme = read(SCREENS_README);
  // Positive control: the audit banner stays, and says why (dated, authenticated).
  assert.match(screensReadme, /\bUNVERIFIED\b/i, "the screens README must mark the captures unverified");
  assert.match(screensReadme, /\bSTALE\b/i, "the screens README must mark the captures stale for upload");
  assert.match(screensReadme, /2026-12-20/, "the audit banner must stay dated");
  assert.match(screensReadme, /authenticated/i, "the banner must require an authenticated re-capture");
  assert.match(screensReadme, /local-only|not part of the clone/i, "the README must say the screenshots are local-only");

  const problems = [
    [GUIDE, read(GUIDE)],
    [LISTINGS, read(LISTINGS)],
    [CHECKLIST, read(CHECKLIST)],
  ].flatMap(([name, text]) => screenshotReadinessProblems(name, text));
  assert.deepEqual(problems, [], problems.join("\n"));

  // The recapture requirement is stated, not implied.
  assert.match(read(CHECKLIST), SCREENSHOT_RECAPTURE_MARKER, `${CHECKLIST}: no authenticated re-capture marker`);

  // Negative fixture: the old "upload these high-res shots" shape is rejected.
  const stale =
    "- **Phone Screenshots**: Upload screenshots from `client-handover/screens/01-customer-app-new/` (29 high-res).";
  assert.ok(
    screenshotReadinessProblems("fixture.md", stale).length >= 2,
    "an unmarked upload instruction with a high-res claim must fail",
  );
  assert.deepEqual(
    screenshotReadinessProblems(
      "fixture.md",
      "- **Phone Screenshots**: `[NEEDS: authenticated re-capture]` Do NOT upload the old PNGs.",
    ),
    [],
    "a marked re-capture note passes",
  );
});

/**
 * W28-R7-F2: the store art in client-handover/store-assets is generic
 * placeholder art (the Customer and Partner 512/1024 icons are byte-identical),
 * yet the guide ticked icons/feature graphics as generated. Real brand art is
 * an owner decision; until it exists the docs must say placeholder + needs-real.
 */
const BRAND_ART_NEEDS =
  /\[NEEDS:[^\]]*(?:owner-approved|brand)[^\]]*(?:icons?|feature graphics?)/i;

function iconReadinessProblems(guideText, listingsText) {
  const problems = [];
  guideText.split(/\r?\n/).forEach((line, index) => {
    if (!/(?:app )?icons?|feature graphics?/i.test(line)) return;
    if (/^\s*[-*]\s*\[x\]/i.test(line)) {
      problems.push(
        `STORE_SUBMISSION_GUIDE.md:${index + 1} ticks icons/feature graphics as done while the art is a placeholder: ${line.trim().slice(0, 140)}`,
      );
    }
  });
  if (!BRAND_ART_NEEDS.test(guideText.replace(/\s+/g, " "))) {
    problems.push("STORE_SUBMISSION_GUIDE.md does not mark real brand icons/feature graphics as needed");
  }
  const listingsFlat = listingsText.replace(/\s+/g, " ");
  if (!/placeholder/i.test(listingsFlat)) {
    problems.push("STORE_LISTINGS_DRAFT.md does not say the current store art is a placeholder");
  }
  if (!BRAND_ART_NEEDS.test(listingsFlat)) {
    problems.push("STORE_LISTINGS_DRAFT.md does not carry the same brand-art [NEEDS] status");
  }
  return problems;
}

test("store icons and feature graphics are marked placeholder + needs-real, never ticked as generated", () => {
  const guide = read(GUIDE);
  const listings = read(LISTINGS);
  assert.deepEqual(iconReadinessProblems(guide, listings), [], iconReadinessProblems(guide, listings).join("\n"));

  // The placeholder files are kept (never deleted by the guard) and are
  // byte-identical between apps, which is what makes them placeholders.
  const assets = path.join(ROOT, "client-handover", "store-assets");
  for (const name of [
    "customer-icon-512x512.png",
    "partner-icon-512x512.png",
    "customer-feature-graphic-1024x500.png",
    "partner-feature-graphic-1024x500.png",
  ]) {
    assert.ok(fs.existsSync(path.join(assets, name)), `placeholder asset ${name} must stay in place`);
  }

  // Negative fixture: the old ticked line is rejected.
  const staleGuide =
    "- [x] Store App Icons (512x512 RGBA for Play, 1024x1024 source artwork) and Feature Graphics (1024x500) generated.";
  assert.ok(iconReadinessProblems(staleGuide, listings).length > 0, "a ticked icon/feature-graphic item must fail");
});

/**
 * W28-R7-F3: screenshots, capture reports and release binaries are local
 * evidence, never source. They were tracked once; the policy is now that they
 * stay out of git (the READMEs remain tracked). This check is fail-closed: if
 * `git ls-files` cannot run, the test fails instead of assuming a clean tree.
 * The fixtures exercise the classifier without git, and nothing here requires
 * the untracked local files to exist on disk.
 */
const LOCAL_ONLY_TRACKED_PATTERNS = [
  [/^client-handover\/screens\/.+\.(?:png|jpe?g)$/i, "screenshot image"],
  [/^client-handover\/screens\/capture-[^/]+\.json$/i, "capture report JSON"],
  [/^client-handover\/release-builds\/(?:.+\/)?[^/]+\.(?:apk|aab)$/i, "release binary"],
];

function trackedLocalOnlyProblems(files) {
  const problems = [];
  for (const file of files) {
    const normalized = file.replace(/\\/g, "/");
    for (const [pattern, label] of LOCAL_ONLY_TRACKED_PATTERNS) {
      if (pattern.test(normalized)) problems.push(`${normalized} is a tracked ${label}; it must stay local-only`);
    }
  }
  return problems;
}

function gitTrackedFiles() {
  try {
    const output = execFileSync("git", ["ls-files", "-z"], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return output.split("\0").filter(Boolean);
  } catch (error) {
    // Fail closed: no git means no proof that binaries/screenshots stay out.
    assert.fail(`git ls-files failed in ${ROOT}; cannot prove local-only assets are untracked: ${error.message}`);
  }
}

test("screenshots, capture reports and release binaries are local-only in git", () => {
  const tracked = gitTrackedFiles();
  assert.ok(
    tracked.map((file) => file.replace(/\\/g, "/")).includes("client-handover/screens/README.md"),
    "the screens README must stay tracked",
  );
  assert.ok(
    tracked.some((file) => /^client-handover\/release-builds\/.+\/README\.md$/.test(file.replace(/\\/g, "/"))),
    "the dated release-builds READMEs must stay tracked",
  );
  const problems = trackedLocalOnlyProblems(tracked);
  assert.deepEqual(problems, [], problems.join("\n"));

  // The ignore policy stays coherent: screens ignored except the README.
  const ignore = read(".gitignore");
  assert.match(ignore, /^client-handover\/screens\/\*$/m, ".gitignore must ignore the screenshots");
  assert.match(
    ignore,
    /^!client-handover\/screens\/README\.md$/m,
    ".gitignore must re-include the screens README",
  );

  // Docs say the assets are local-only, not part of a clone.
  assert.match(read(SCREENS_README), /local-only|not part of the clone/i);
  assert.match(read(CHECKLIST), /local-only/i);

  // Regression fixtures (no git, no files on disk): each tracked asset fails.
  assert.equal(trackedLocalOnlyProblems(["client-handover/screens/01-customer-app-new/02-home.png"]).length, 1);
  assert.equal(trackedLocalOnlyProblems(["client-handover/screens/capture-customer-report.json"]).length, 1);
  assert.equal(trackedLocalOnlyProblems(["client-handover/release-builds/2026-12-17/burgonomics-partner-ANDROID-PRODUCTION-v1.0.1-code3.aab"]).length, 1);
  // READMEs are allowed to stay tracked.
  assert.deepEqual(
    trackedLocalOnlyProblems([
      "client-handover/screens/README.md",
      "client-handover/release-builds/2026-12-17/README.md",
    ]),
    [],
  );
});
