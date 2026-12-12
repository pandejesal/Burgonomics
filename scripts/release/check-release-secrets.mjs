// Signed-Android release gate. FAIL LOUD (exit 1) when any existing keystore
// secret is absent. Secret names are the long-standing ones both app repos'
// gradle configs read (STORE_SUBMISSION_GUIDE.md §295): RELEASE_KEYSTORE_BASE64,
// RELEASE_STORE_PASSWORD, RELEASE_KEY_PASSWORD, RELEASE_KEY_ALIAS.
// Values are never printed — only missing variable NAMEs are reported.
const REQUIRED = [
  "RELEASE_KEYSTORE_BASE64",
  "RELEASE_STORE_PASSWORD",
  "RELEASE_KEY_PASSWORD",
  "RELEASE_KEY_ALIAS",
];

export function validateReleaseSecrets(env = process.env) {
  const problems = [];
  for (const name of REQUIRED) {
    if (!(env[name] ?? "").trim()) {
      problems.push(`${name} is absent`);
    }
  }
  const keystoreBase64 = (env.RELEASE_KEYSTORE_BASE64 ?? "").trim();
  if (keystoreBase64) {
    let decodedBytes = 0;
    try {
      decodedBytes = Buffer.from(keystoreBase64, "base64").byteLength;
    } catch {
      decodedBytes = 0;
    }
    if (decodedBytes === 0) {
      problems.push("RELEASE_KEYSTORE_BASE64 does not decode to any bytes (corrupt or empty keystore)");
    }
  }
  return problems;
}

const isMain = process.argv[1]?.endsWith("check-release-secrets.mjs");
if (isMain) {
  const appLabel = process.argv[2] ?? "app";
  const problems = validateReleaseSecrets();
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::RELEASE-SECRETS GATE FAILED (${appLabel}): ${problem}`);
    console.error(`::error::Signed AAB build aborted for ${appLabel}: provision the RELEASE_* secrets in its android-release environment and re-run. No unsigned/debug fallback.`);
    process.exit(1);
  }
  console.log(`release-secrets gate OK (${appLabel}): keystore + passwords + alias present (values not printed)`);
}
