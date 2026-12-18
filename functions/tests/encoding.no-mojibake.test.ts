import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * Encoding guard (W9-R1 O1 follow-up).
 *
 * A UTF-8 source file that is read/written through a cp1252 (Windows-1252)
 * toolchain silently turns every non-ASCII character into a mojibake PAIR:
 * an em dash becomes `a-hat + euro + quote`, a right arrow `a-hat + dagger`,
 * a curly quote `a-hat + euro + tm`, an accented letter `A-tilde + (c)`. Those
 * sequences reach the wire verbatim — that is how the customer-facing copy in
 * `payments/outletStatus.ts` started shipping "please retry in a moment" with
 * three junk characters instead of a dash to real devices.
 *
 * This is a static, hermetic scan of `functions/src`: no emulator, no network,
 * no build step. It names every offending file and line, so the guard fails for
 * the reason it exists rather than with a bare "expected 0".
 *
 * The patterns are built from code points on purpose: a guard file that itself
 * contains the junk would trip every future repo-wide grep (and this scan).
 * They are the classic cp1252 PAIRS, not "any non-ASCII character" — the
 * codebase legitimately ships an em dash and an arrow in operator copy.
 */

const SRC = resolve(__dirname, "../src");

/** The first byte(s) of each cp1252-decoded UTF-8 sequence. */
const LEAD = {
  /** U+00E2 U+20AC: the euro-sign byte pair of a 3-byte UTF-8 char. */
  punctuation: "\u00e2\u20ac",
  /** U+00E2 U+2020: the dagger byte pair (arrows). */
  arrow: "\u00e2\u2020",
  /** U+00C3: a Latin-1 cap A, i.e. the first byte of a 2-byte UTF-8 char. */
  latin1Letter: "\u00c3",
  /** U+00C2: a Latin-1 cap A-circumflex (non-breaking space / symbols). */
  latin1Symbol: "\u00c2",
  /** U+00EF U+00BB U+00BF: a UTF-8 BOM decoded as cp1252. */
  bom: "\u00ef\u00bb\u00bf",
};

interface MojibakePattern {
  label: string;
  pattern: RegExp;
}

const PATTERNS: MojibakePattern[] = [
  {
    label: "cp1252-decoded UTF-8 punctuation (em dash / quotes / ellipsis)",
    pattern: new RegExp(LEAD.punctuation),
  },
  {
    label: "cp1252-decoded arrow",
    pattern: new RegExp(LEAD.arrow),
  },
  {
    // The second byte of a Latin-1 pair is always in the C1 range, which a
    // genuine "A-tilde" in prose practically never is.
    label: "Latin-1-decoded UTF-8 letter",
    pattern: new RegExp(`${LEAD.latin1Letter}[\\u0080-\\u00ff]`),
  },
  {
    label: "Latin-1-decoded UTF-8 symbol",
    pattern: new RegExp(`${LEAD.latin1Symbol}[\\u0080-\\u00bf]`),
  },
  {
    label: "cp1252-decoded BOM mid-file",
    pattern: new RegExp(LEAD.bom),
  },
  // Last-resort marker: the decoder replaced bytes it could not map.
  { label: "Unicode replacement character (U+FFFD)", pattern: /\uFFFD/ },
];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("functions/src ships clean UTF-8 (no cp1252 mojibake)", () => {
  const files = walk(SRC);

  it("scans a non-trivial source tree (the walk itself is not broken)", () => {
    // A silently empty walk would make every assertion below vacuous.
    expect(files.length).toBeGreaterThan(150);
  });

  it("contains no mojibake sequence", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        for (const { label, pattern } of PATTERNS) {
          if (pattern.test(lines[index])) {
            offenders.push(`${relative(SRC, file)}:${index + 1} [${label}] ${lines[index].trim()}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the sequences it hunts out of its own source (guard self-check)", () => {
    // The patterns must actually match the shapes they name, otherwise the
    // guard could pass because it matches nothing at all.
    const emDashJunk = "\u00e2\u20ac\u201d";
    const arrowJunk = "\u00e2\u2020\u2019";
    const letterJunk = "\u00c3\u00a9";
    expect(PATTERNS[0].pattern.test(emDashJunk)).toBe(true);
    expect(PATTERNS[1].pattern.test(arrowJunk)).toBe(true);
    expect(
      PATTERNS[2].pattern.test(letterJunk),
      "the Latin-1 letter pair pattern must catch the accent junk"
    ).toBe(true);
    expect(PATTERNS[4].pattern.test(LEAD.bom)).toBe(true);
    // ...and must NOT match the honest characters the codebase uses.
    for (const { pattern } of PATTERNS) {
      expect(pattern.test("An em dash — and an arrow → are fine.")).toBe(false);
      expect(pattern.test("Say 'hello' (fine) at 10:30.")).toBe(false);
    }
  });
});
