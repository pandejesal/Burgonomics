import { describe, it, expect } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * CONTRACT: `scripts/verify-firestore-indexes.mjs` must keep checking the query
 * shapes the backend actually runs.
 *
 * The deploy preflight is only worth trusting while it cannot rot. A shape in
 * that script that no source file issues any more is a false gate (it proves an
 * index nobody needs), and a source query that the script does not exercise is
 * an index that can go missing unnoticed — which is exactly how the POS
 * pending-alert worker died silently on 2026-12-04 (only the ASCENDING variant
 * of (petpoojaStatus, createdAt) was declared while the worker scanned DESC).
 *
 * This test reads `functions/src/` and fails on either kind of drift:
 *   (a) every shape corresponds to a real `.where(...).orderBy(...)` chain in
 *       the file the shape names;
 *   (b) the five alert statuses are all covered, and the script's status list
 *       still matches `ALERT_STATUSES` in the worker;
 *   (c) the partner ratings read path stays in the gate. It is the newest
 *       shape added to the backend and has no client-side fallback when its
 *       (branchId, createdAt DESC) composite goes missing.
 */

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FUNCTIONS_ROOT = path.resolve(TEST_DIR, "..");
const SRC_ROOT = path.join(FUNCTIONS_ROOT, "src");
const SCRIPT_PATH = path.resolve(FUNCTIONS_ROOT, "..", "scripts", "verify-firestore-indexes.mjs");

interface IndexShape {
  id: string;
  collection: string;
  filters: Array<{ field: string; op: string; value?: unknown }>;
  orderBy: { field: string; direction: "asc" | "desc" };
  purpose: string;
  source: string;
}

const { ALERT_STATUSES, INDEX_SHAPES, parseArgs } = (await import(
  pathToFileURL(SCRIPT_PATH).href
)) as {
  ALERT_STATUSES: string[];
  INDEX_SHAPES: IndexShape[];
  parseArgs: (argv: string[]) => { project: string | null; help: boolean };
};

/**
 * Constant declarations across `src/`: name → declared string(s) or another
 * identifier. Queries spell fields/collections through constants in several
 * places (`SETTLEMENT_TIME_FIELD` is itself an alias of an imported constant,
 * and the anonymisation ledger uses `ANONYMISATION_LEDGER`), so resolution has
 * to chase those chains. Built once per test process.
 */
let declarationIndex: Map<string, string[]> | null = null;

function declarations(): Map<string, string[]> {
  if (declarationIndex) return declarationIndex;
  const index = new Map<string, string[]>();
  for (const file of sourceFiles()) {
    const text = stripComments(readFileSync(file, "utf8"));
    for (const match of text.matchAll(
      /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g
    )) {
      const name = match[1];
      const value = match[2].trim();
      const literal = value.match(/^(["'])([^"']+)\1$/);
      const identifier = /^[A-Za-z_$][\w$]*$/.test(value) ? value : null;
      const declared = literal ? literal[2] : identifier;
      if (!declared) continue;
      const values = index.get(name) ?? [];
      if (!values.includes(declared)) values.push(declared);
      index.set(name, values);
    }
  }
  declarationIndex = index;
  return index;
}

/**
 * Every string value a call argument can denote, following identifier chains
 * (bounded, cycle-safe). An unresolvable identifier keeps its own name so the
 * shape fails loudly instead of matching by accident.
 */
function argumentValues(token: string, depth = 0, seen = new Set<string>()): string[] {
  const trimmed = token.trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(trimmed)) return [unquote(trimmed)];
  if (depth > 5 || seen.has(trimmed)) return [trimmed];
  const declared = declarations().get(trimmed);
  if (!declared) return [trimmed];
  seen.add(trimmed);
  return [...new Set(declared.flatMap((value) => argumentValues(value, depth + 1, seen)))];
}

/**
 * Remove comments without touching string content, so a commented-out query
 * can never satisfy the contract and a URL inside a string cannot truncate the
 * line. Template literals are treated as opaque strings.
 */
function stripComments(source: string): string {
  let out = "";
  let quote: string | null = null;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        index++;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") index++;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        index++;
      }
      index++;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
    }
    out += char;
  }
  return out;
}

function unquote(token: string): string {
  const trimmed = token.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

interface SourceVocabulary {
  collections: Set<string>;
  /** `${field}|${op}` for every `.where(...)` in the file. */
  wheres: Set<string>;
  /** `${field}|${direction}` for every `.orderBy(...)` in the file. */
  orderBys: Set<string>;
}

/**
 * What one source file actually queries: resolved collection names, where
 * field/operator pairs, and orderBy field/direction pairs.
 */
function vocabulary(source: string): SourceVocabulary {
  const collections = new Set<string>();
  const wheres = new Set<string>();
  const orderBys = new Set<string>();

  for (const match of source.matchAll(/\.collection(?:Group)?\(\s*([^)]+?)\s*\)/g)) {
    for (const collection of argumentValues(match[1])) collections.add(collection);
  }

  for (const match of source.matchAll(/\.where\(\s*([^,]+?)\s*,\s*(["'])([^"']+)\2/g)) {
    for (const field of argumentValues(match[1])) wheres.add(`${field}|${match[3]}`);
  }

  // Direction is optional in the SDK (`orderBy(field)` is ascending).
  for (const match of source.matchAll(
    /\.orderBy\(\s*([^,)]+?)\s*(?:,\s*(["'])([A-Za-z]+)\2\s*)?\)/g
  )) {
    const direction = (match[3] ?? "asc").toLowerCase();
    for (const field of argumentValues(match[1])) orderBys.add(`${field}|${direction}`);
  }

  return { collections, wheres, orderBys };
}

function readShapeSource(shape: IndexShape): string {
  return stripComments(readFileSync(path.join(FUNCTIONS_ROOT, shape.source), "utf8"));
}

/** All TypeScript sources under src/, so we can prove nothing is orphaned. */
function sourceFiles(dir: string = SRC_ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolute);
    return entry.isFile() && entry.name.endsWith(".ts") ? [absolute] : [];
  });
}

describe("index-shape contract (scripts/verify-firestore-indexes.mjs)", () => {
  it("checks a non-empty list of shapes with unique ids and real source files", () => {
    expect(INDEX_SHAPES.length).toBeGreaterThanOrEqual(10);
    const ids = INDEX_SHAPES.map((shape) => shape.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const shape of INDEX_SHAPES) {
      expect(shape.collection.length).toBeGreaterThan(0);
      expect(shape.filters.length).toBeGreaterThan(0);
      expect(shape.orderBy.field.length).toBeGreaterThan(0);
      expect(["asc", "desc"]).toContain(shape.orderBy.direction);
      expect(existsSync(path.join(FUNCTIONS_ROOT, shape.source))).toBe(true);
    }
  });

  it("every shape maps to a real where(...).orderBy(...) pair in its source", () => {
    const orphaned: string[] = [];

    for (const shape of INDEX_SHAPES) {
      const queried = vocabulary(readShapeSource(shape));

      if (!queried.collections.has(shape.collection)) {
        orphaned.push(`${shape.id}: no .collection("${shape.collection}") in ${shape.source}`);
        continue;
      }

      for (const filter of shape.filters) {
        if (!queried.wheres.has(`${filter.field}|${filter.op}`)) {
          orphaned.push(
            `${shape.id}: no .where(${filter.field}, "${filter.op}", …) in ${shape.source}`
          );
        }
      }

      const orderKey = `${shape.orderBy.field}|${shape.orderBy.direction}`;
      if (!queried.orderBys.has(orderKey)) {
        orphaned.push(
          `${shape.id}: no .orderBy(${shape.orderBy.field}, "${shape.orderBy.direction}") in ${shape.source}`
        );
      }
    }

    expect(orphaned).toEqual([]);
  });

  it("covers the order_ratings branch read with a limit(1) probe", () => {
    const ratings = INDEX_SHAPES.filter(
      (shape) => shape.id === "order_ratings_branch_id_created_at_desc"
    );
    expect(ratings).toHaveLength(1);

    const shape = ratings[0];
    expect(shape.collection).toBe("order_ratings");
    expect(
      shape.filters.some((filter) => filter.field === "branchId" && filter.op === "==")
    ).toBe(true);
    expect(shape.orderBy).toEqual({ field: "createdAt", direction: "desc" });
    expect(shape.source).toBe("src/modules/ratings/ratingsReadService.ts");
    expect(existsSync(path.join(FUNCTIONS_ROOT, shape.source))).toBe(true);

    // buildQuery applies limit(1) to every shape; pin it so a future refactor
    // cannot turn this read-only index check into an unbounded scan.
    expect(readFileSync(SCRIPT_PATH, "utf8")).toMatch(/\.limit\(1\)/);
  });

  it("covers every alert status with a descending createdAt scan", () => {
    const descStatuses = INDEX_SHAPES.filter(
      (shape) =>
        shape.collection === "orders" &&
        shape.orderBy.field === "createdAt" &&
        shape.orderBy.direction === "desc" &&
        shape.filters.some((filter) => filter.field === "petpoojaStatus")
    ).map(
      (shape) =>
        shape.filters.find((filter) => filter.field === "petpoojaStatus")?.value as string
    );

    expect([...descStatuses].sort()).toEqual([...ALERT_STATUSES].sort());
  });

  it("keeps its status list in lockstep with ALERT_STATUSES in the worker", () => {
    const worker = readFileSync(
      path.join(SRC_ROOT, "modules", "petpooja", "posPendingAlerts.ts"),
      "utf8"
    );
    const block = worker.match(/const ALERT_STATUSES = \[([\s\S]*?)\] as const;/);
    expect(block, "ALERT_STATUSES array not found in posPendingAlerts.ts").not.toBeNull();
    const workerStatuses = [...(block?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]
    );

    expect([...workerStatuses].sort()).toEqual([...ALERT_STATUSES].sort());
  });

  it("refuses to run without an explicit project", () => {
    expect(parseArgs([]).project).toBeNull();
    expect(parseArgs(["--project", "burgonomics-7faa8"]).project).toBe("burgonomics-7faa8");
    expect(() => parseArgs(["--project"])).toThrow(/requires a value/);
    expect(parseArgs(["--help"]).help).toBe(true);
  });

  it("contains no query shape that no TypeScript source uses", () => {
    // Belt and braces for (a): union the vocabulary of every file under src/
    // and require each shape to appear somewhere in it, not merely in the file
    // it names. An orphaned shape (source deleted or rewritten) fails here even
    // if the named file happens to keep a stale chain.
    const corpus = sourceFiles().map((file) =>
      vocabulary(stripComments(readFileSync(file, "utf8")))
    );
    const collections = new Set(corpus.flatMap((entry) => [...entry.collections]));
    const wheres = new Set(corpus.flatMap((entry) => [...entry.wheres]));
    const orderBys = new Set(corpus.flatMap((entry) => [...entry.orderBys]));

    for (const shape of INDEX_SHAPES) {
      expect(
        collections.has(shape.collection),
        `${shape.id}: collection ${shape.collection} is orphaned in src/`
      ).toBe(true);
      for (const filter of shape.filters) {
        expect(
          wheres.has(`${filter.field}|${filter.op}`),
          `${shape.id}: filter ${filter.field} ${filter.op} is orphaned in src/`
        ).toBe(true);
      }
      expect(
        orderBys.has(`${shape.orderBy.field}|${shape.orderBy.direction}`),
        `${shape.id}: orderBy ${shape.orderBy.field} ${shape.orderBy.direction} is orphaned in src/`
      ).toBe(true);
    }
  });
});
