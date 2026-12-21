"use strict";
// 2026-12-21 security audit: the root .gitignore missed common credential
// filenames, so a downloaded .pem/.pfx key, an .npmrc registry token, or a
// Firebase admin SDK / service-account JSON appeared as a commit candidate.
// This pins the rules. Tracked exceptions (the QA certificate under stages/,
// functions/.env.example) stay tracked: an ignore rule cannot untrack a
// committed file, and !.env.example keeps the example committable.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");

test("root .gitignore ignores credential key material and service-account files", () => {
  const patterns = fs
    .readFileSync(path.join(ROOT, ".gitignore"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim());
  for (const required of [
    "*.pem",
    "*.pfx",
    ".npmrc",
    "*firebase-adminsdk*.json",
    "*service[-_]account*.json",
    "*[Ss]ervice[Aa]ccount*.json",
  ]) {
    assert.ok(patterns.includes(required), `.gitignore must ignore ${required} (credential material, never source)`);
    assert.ok(!patterns.includes(`!${required}`), `.gitignore must not re-include ${required}`);
  }
  assert.ok(patterns.includes("!.env.example"), ".gitignore must keep .env.example committable");
});
