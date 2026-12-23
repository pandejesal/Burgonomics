import { isMainModule } from "./is-main.mjs";

// Production Razorpay live-key gate. FAIL LOUD (exit 1) when any live key is
// absent, is a test key (rzp_test_*), or looks like a mock/placeholder.
// Canonical names are RAZORPAY_* (functions/.env.example); RZP_LIVE_* aliases
// are accepted so environment secrets may be provisioned under either name.
// Values are never printed — only the offending variable NAME is reported.
const ALIASES = {
  RAZORPAY_KEY_ID: ["RAZORPAY_KEY_ID", "RZP_LIVE_KEY_ID"],
  RAZORPAY_KEY_SECRET: ["RAZORPAY_KEY_SECRET", "RZP_LIVE_KEY_SECRET"],
  RAZORPAY_WEBHOOK_SECRET: ["RAZORPAY_WEBHOOK_SECRET", "RZP_LIVE_WEBHOOK_SECRET"],
};

const MOCKLIKE = /mock|example|placeholder|changeme|xxxx/i;

export function validateLiveKeys(env = process.env) {
  const problems = [];
  const values = {};
  for (const [canonical, names] of Object.entries(ALIASES)) {
    const value = names.map((name) => (env[name] ?? "").trim()).find(Boolean) ?? "";
    values[canonical] = value;
    if (!value) {
      problems.push(`${canonical} is absent (set ${names.join(" or ")} in the production environment)`);
    } else if (MOCKLIKE.test(value)) {
      problems.push(`${canonical} looks like a mock/placeholder value`);
    }
  }
  const keyId = values.RAZORPAY_KEY_ID;
  if (keyId && !/^rzp_live_[A-Za-z0-9]+$/.test(keyId)) {
    problems.push("RAZORPAY_KEY_ID is not a live key (must be rzp_live_<alphanumeric>; rzp_test_* and a bare prefix are rejected in production)");
  }
  for (const canonical of ["RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"]) {
    const value = values[canonical];
    if (value && value.length < 8) {
      problems.push(`${canonical} is implausibly short (< 8 chars) — refusing to deploy on a stub secret`);
    }
  }
  return { problems, values };
}

const isMain = isMainModule(process.argv[1], "check-live-keys.mjs");
if (isMain) {
  const { problems } = validateLiveKeys();
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::LIVE-KEY GATE FAILED: ${problem}`);
    console.error("::error::Production deploy aborted: no mock success. Provision the live Razorpay keys and re-run.");
    process.exit(1);
  }
  console.log("live-key gate OK: RAZORPAY_KEY_ID is rzp_live_*; secret + webhook secret present (values not printed)");
}
