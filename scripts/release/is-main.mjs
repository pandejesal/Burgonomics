// One rule for every "is this file the process entry point?" check.
//
// Four release gates compared `process.argv[1]?.endsWith("<exact lowercase
// name>")`. On Windows the file system is case-insensitive, so
// `node scripts/release/CHECK-LIVE-KEYS.MJS` executes the file while the guard
// is false: no output, exit 0, and the operator believes the gate passed.
// Compare the basename, case-insensitively, so an odd spelling still runs it.
import { basename } from "node:path";

/** True when `argv1` is the named entry file (case-insensitive basename). */
export function isMainModule(argv1, expectedFile) {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  if (typeof expectedFile !== "string" || expectedFile.length === 0) return false;
  // Normalise separators first: a Windows-style path must compare correctly on
  // a POSIX runner (and vice versa), otherwise the guard is false on CI.
  const normalize = (value) => value.replace(/\\/g, "/");
  return basename(normalize(argv1)).toLowerCase() === basename(normalize(expectedFile)).toLowerCase();
}
