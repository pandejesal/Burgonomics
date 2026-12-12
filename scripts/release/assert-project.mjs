// Deploy-target guard: the operator-typed confirmation project must equal the
// project's expected id exactly. FAIL LOUD (exit 1) on any mismatch — and a
// staging target of burgonomics-prod is refused unconditionally, even if a
// future caller passes it as "expected" by mistake.
// Usage: node scripts/release/assert-project.mjs <expected-project> <actual-project>
const [expected, actual] = process.argv.slice(2).map((arg) => (arg ?? "").trim());

if (!expected || !actual) {
  console.error("::error::assert-project: both <expected-project> and <actual-project> are required");
  process.exit(2);
}
if (expected === "burgonomics-7faa8" && actual === "burgonomics-prod") {
  console.error("::error::assert-project: STAGING MUST NEVER TARGET burgonomics-prod — refusing to deploy");
  process.exit(1);
}
if (actual !== expected) {
  console.error(`::error::assert-project: typed target '${actual}' != expected '${expected}' — refusing to deploy`);
  process.exit(1);
}
console.log(`assert-project OK: target is ${actual}`);
