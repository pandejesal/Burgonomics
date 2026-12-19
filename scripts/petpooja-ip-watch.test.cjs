"use strict";

/**
 * W21-R7-F05: scripts/petpooja-ip-watch.ps1 copies a whitelist request to the
 * clipboard. That template named a person, a Gmail account, ISP CIDRs and a
 * staging Cloud Run host - none of which belongs in a vendor request. It now
 * names the static production egress, the production webhook base and a role
 * mailbox. This guard keeps the stale identities from coming back.
 *
 *   node --test scripts/petpooja-ip-watch.test.cjs
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SCRIPT = fs.readFileSync(path.join(ROOT, "scripts", "petpooja-ip-watch.ps1"), "utf8");

test("the Petpooja IP-watch request names no person, ISP CIDR, Gmail account or run.app host", () => {
  for (const forbidden of [
    /\.run\.app\b/i,
    /103\.250\./,
    /43\.242\./,
    /@gmail\.com/i,
    /\bShivam\b/i,
    /\bJesal\s+Pande\b/i,
  ]) {
    assert.doesNotMatch(SCRIPT, forbidden, `the whitelist template still carries ${forbidden}`);
  }
});

test("the Petpooja IP-watch request names the static egress, production URLs and role contact", () => {
  assert.match(SCRIPT, /34\.180\.60\.7/, "the static production egress must be stated");
  assert.match(
    SCRIPT,
    /https:\/\/asia-south1-burgonomics-prod\.cloudfunctions\.net\/api\/petpooja\//,
    "the production Petpooja webhook base must be stated",
  );
  assert.match(SCRIPT, /support@burgonomics\.com/, "the sender must be the role mailbox");
  assert.doesNotMatch(SCRIPT, /\bCIDR\b/i, "no ISP CIDR negotiation belongs in the request");
});
