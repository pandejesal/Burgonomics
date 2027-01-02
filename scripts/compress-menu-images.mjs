#!/usr/bin/env node
/**
 * Menu image payload compression.
 *
 * Two jobs, and only one of them runs by default:
 *
 * 1. **Responsive WebP variants** (default, idempotent). Every menu photo that
 *    ships in `public/images/menu` is re-encoded at the widths the app actually
 *    renders, into a deterministic filename so a checked-in TS helper can build
 *    `srcSet` without a runtime manifest:
 *
 *        /images/menu/classic-burgers/hero-burger.jpg
 *          → /images/menu/web/classic-burgers-hero-burger-96.webp
 *          → ...-192.webp ...-384.webp ...-768.webp
 *
 *    A 96px row thumbnail used to download a 900-1200px JPEG; it now downloads
 *    a ~3-8KB WebP. The originals stay in place: they are the fallback for
 *    `SafeImage`, the only water source for re-encoding, and what the admin and
 *    integration tests read.
 *
 * 2. **In-place original trimming** (`--optimize-originals` only). The legacy
 *    behaviour of this script: resize the JPEGs themselves to <=1200px. It is
 *    destructive and no longer part of a normal run — re-running it repeatedly
 *    re-encodes the same pixels and drifts quality.
 *
 * Backends: `sharp` if resolvable (foundation node_modules), otherwise Pillow
 * from the Anaconda Python (`python -c`, one process for the whole batch).
 * Both produce identical geometry; only the encoder differs. Missing both is a
 * hard failure — silently shipping no variants is worse than a red script.
 *
 * Usage:
 *   node scripts/compress-menu-images.mjs                    # variants, all targets
 *   node scripts/compress-menu-images.mjs --target foundation
 *   node scripts/compress-menu-images.mjs --force             # rebuild existing variants
 *   node scripts/compress-menu-images.mjs --optimize-originals
 *   node scripts/compress-menu-images.mjs --dry-run           # report only
 *
 * Targets: `foundation` (customer app menu, 96/192/384/768 → `images/menu/web`),
 * `partner` (partner app menu, 32/64/96 → `images/menu/thumbs`) and
 * `partner-logo` (the 735KB 977x1024 wordmark, 32/64/96/128 →
 * `images/brand`), so the 30-32px logo in the partner header stops pulling the
 * full PNG.
 *
 * Naming is stable across machines and runs: the path relative to
 * `public/images/menu`, minus its extension, lowercased, accents folded, every
 * run of non-alphanumerics collapsed to `-`. Folder names are part of the base
 * so `pizza/tandoori-paneer-pizza.jpg` can never collide with the root-level
 * `Tandoori paneer pizza.png`. `menuImageMap.ts` mirrors this in
 * `menuImageVariantBase()` — change both together.
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Quality: visually indistinguishable at every width we emit, ~75-80%. */
const WEBP_QUALITY = 78;

const TARGETS = [
  {
    name: 'foundation',
    // Customer app: row thumbs (96), retina row (192/384), grid/hero (384/768).
    dir: path.join(ROOT, 'burgonomics-foundation-core/public/images/menu'),
    outDir: 'web',
    widths: [96, 192, 384, 768],
  },
  {
    name: 'partner',
    // Partner app: admin TopItems thumbnails are 32px; 64/96 cover 2x/3x.
    dir: path.join(ROOT, 'burgonomics-partner/public/images/menu'),
    outDir: 'thumbs',
    widths: [32, 64, 96],
  },
  {
    name: 'partner-logo',
    // The wordmark is a 977x1024 735KB PNG rendered at 30-32px in the partner
    // header/sidebar. Emitted once per needed density instead.
    files: [{ rel: 'burgonomics-logo', abs: path.join(ROOT, 'burgonomics-partner/public/burgonomics-logo.png') }],
    outDirAbs: path.join(ROOT, 'burgonomics-partner/public/images/brand'),
    widths: [32, 64, 96, 128],
    lossless: true,
  },
];

/** Sources and destination for a target: a whole image dir, or an explicit list. */
function targetSources(target) {
  if (target.files) {
    return {
      entries: target.files.map((file) => ({ abs: file.abs, rel: file.rel })),
      outDirAbs: target.outDirAbs,
    };
  }
  return {
    entries: listImages(target.dir).map((rel) => ({ abs: path.join(target.dir, rel), rel })),
    outDirAbs: path.join(target.dir, target.outDir),
  };
}

/** The one place the variant filename is defined. Mirrored in menuImageMap.ts. */
function variantBase(relPath) {
  return relPath
    .replace(/\.[a-z0-9]+$/i, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;
/** Files this script wrote: never treat them as sources (keeps re-runs stable). */
const GENERATED = /-(?:32|64|96|192|384|768)\.webp$/;

/**
 * Two source files whose folded names are identical (`tandoori paneer.jpg` vs
 * `tandoori_paneer.jpg`) cannot both own `<base>-96.webp`. Rather than invent a
 * hidden hash the app could not reproduce, such a group is skipped and reported:
 * both keep rendering from their originals, nobody gets another file's pixels.
 * Fixing it is a rename in the asset set, which is not this script's call.
 */
function collidingBases(sources) {
  const byBase = new Map();
  for (const rel of sources) {
    const base = variantBase(rel);
    byBase.set(base, [...(byBase.get(base) ?? []), rel]);
  }
  return new Map([...byBase].filter(([, rels]) => rels.length > 1));
}

function listImages(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listImages(path.join(dir, entry.name), rel));
    else if (IMAGE_EXT.test(entry.name) && !GENERATED.test(entry.name)) out.push(rel);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------

function loadSharp() {
  for (const id of ['../burgonomics-foundation-core/node_modules/sharp', 'sharp']) {
    try {
      return require(id);
    } catch {
      /* try the next location */
    }
  }
  return null;
}

const PILLOW_SNIPPET = `
import json, os, sys
from PIL import Image, ImageOps
jobs = json.load(sys.stdin)
out = []
for job in jobs:
    src, dst, width = job["src"], job["dst"], job["width"]
    try:
        with Image.open(src) as im:
            im = ImageOps.exif_transpose(im)
            # WebP keeps alpha; preserve RGBA/LA/PA and palette images with transparency.
            has_alpha = im.mode in ("RGBA", "LA", "PA") or (
                im.mode == "P" and "transparency" in im.info
            )
            im = im.convert("RGBA" if has_alpha else "RGB")
            height = max(1, round(im.height * width / im.width))
            resized = im.resize((width, height), Image.LANCZOS)
            if job.get("lossless"):
                resized.save(dst, "WEBP", lossless=True, method=6)
            else:
                resized.save(dst, "WEBP", quality=job["quality"], method=6)
        out.append({"dst": dst, "ok": True, "bytes": os.stat(dst).st_size})
    except Exception as exc:  # noqa: BLE001 - reported, never silently swallowed
        out.append({"dst": dst, "ok": False, "error": str(exc)})
json.dump(out, sys.stdout)
`;

function pythonGenerate(jobs) {
  const python = process.env.PYTHON || 'python';
  const stdout = execFileSync(python, ['-c', PILLOW_SNIPPET], {
    input: JSON.stringify(jobs),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

async function sharpGenerate(jobs) {
  const sharp = loadSharp();
  const out = [];
  for (const job of jobs) {
    try {
      const info = await sharp(job.src)
        .rotate()
        .resize({ width: job.width, withoutEnlargement: true })
        .webp(job.lossless ? { lossless: true, effort: 5 } : { quality: job.quality, effort: 5 })
        .toFile(job.dst);
      out.push({ dst: job.dst, ok: true, bytes: info.size });
    } catch (err) {
      out.push({ dst: job.dst, ok: false, error: err.message });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Responsive variant pass
// ---------------------------------------------------------------------------

async function emitVariants(target, { force, dryRun, log }) {
  const hasSources = Boolean(target.files) || fs.existsSync(target.dir);
  const { entries, outDirAbs } = hasSources
    ? targetSources(target)
    : { entries: [], outDirAbs: '' };

  if (!entries.length) {
    log(`! ${target.name}: no image source at ${target.dir ?? target.outDirAbs}`);
    return { target: target.name, generated: 0, upToDate: 0, bytes: 0, failures: [], skipped: [] };
  }

  const outDir = outDirAbs;
  const sources = entries.map((entry) => entry.rel);
  const collisions = collidingBases(sources);
  const skipped = [];
  const jobs = [];
  const failures = [];
  let upToDate = 0;

  let sourceDims;
  if (dryRun) {
    // Sizing needs the pixel width to avoid upscaling; skip that check in a
    // dry run and assume the configured widths are safe.
    sourceDims = async () => null;
  } else if (loadSharp()) {
    const sharp = loadSharp();
    sourceDims = async (src) => (await sharp(src).metadata()).width;
  } else {
    sourceDims = async () => null; // Pillow caps resizes itself via withoutEnlargement
  }

  for (const entry of entries) {
    const rel = entry.rel;
    const src = entry.abs;
    const base = variantBase(rel);
    if (collisions.has(base)) {
      skipped.push(`${rel} (name collides with ${collisions.get(base).filter((r) => r !== rel).join(', ')})`);
      continue;
    }
    const width = await sourceDims(src);
    for (const w of target.widths) {
      const dst = path.join(outDir, `${base}-${w}.webp`);
      if (width && w > width) {
        failures.push(`${rel}: source is ${width}px, cannot emit a ${w}px variant`);
        continue;
      }
      const exists = fs.existsSync(dst);
      if (exists && !force) {
        const srcStat = fs.statSync(src);
        const dstStat = fs.statSync(dst);
        if (dstStat.mtimeMs >= srcStat.mtimeMs) {
          upToDate += 1;
          continue;
        }
      }
      jobs.push({
        src,
        dst,
        width: w,
        quality: WEBP_QUALITY,
        ...(target.lossless ? { lossless: true } : {}),
      });
    }
  }

  const outLabel = `${path.relative(path.dirname(outDir), outDir)}/`;

  if (dryRun) {
    log(
      `~ ${target.name}: ${sources.length} sources → ${jobs.length} variants pending in ${outLabel}` +
        (skipped.length ? `, ${skipped.length} source(s) skipped` : ''),
    );
    for (const reason of skipped) log(`    ! skipped ${reason}`);
    return { target: target.name, generated: 0, upToDate, bytes: 0, failures, skipped, planned: jobs.length };
  }

  if (!jobs.length) {
    log(`= ${target.name}: all ${upToDate} variants already up to date`);
    for (const reason of skipped) log(`    ! skipped ${reason}`);
    return { target: target.name, generated: 0, upToDate, bytes: 0, failures, skipped };
  }

  fs.mkdirSync(outDir, { recursive: true });

  let results;
  const sharp = loadSharp();
  if (sharp) {
    results = await sharpGenerate(jobs);
  } else {
    try {
      results = pythonGenerate(jobs);
    } catch (err) {
      throw new Error(
        `No image backend available. Install 'sharp' in burgonomics-foundation-core/node_modules ` +
          `or make Pillow ('python -c "import PIL"') reachable. Underlying error: ${err.message}`,
      );
    }
  }

  let bytes = 0;
  let generated = 0;
  for (const result of results) {
    if (!result.ok) {
      failures.push(`${path.relative(outDir, result.dst)}: ${result.error}`);
      continue;
    }
    generated += 1;
    bytes += result.bytes;
  }

  log(
    `✓ ${target.name}: generated ${generated} variant(s) (${(bytes / 1024).toFixed(0)}KB) from ` +
      `${sources.length} source image(s) in ${outLabel}; ${upToDate} already current` +
      (skipped.length ? `; ${skipped.length} source(s) skipped (name collision)` : ''),
  );
  for (const reason of skipped) log(`    ! skipped ${reason}`);
  return { target: target.name, generated, upToDate, bytes, failures, skipped, sources: sources.length };
}

/** How much the smallest slot actually downloads, before vs after. */
async function reportThumbPayload(target, widths) {
  const thumb = widths[0];
  const { entries, outDirAbs } = targetSources(target);
  let beforeBytes = 0;
  let afterBytes = 0;
  let counted = 0;
  for (const entry of entries) {
    const dst = path.join(outDirAbs, `${variantBase(entry.rel)}-${thumb}.webp`);
    if (!fs.existsSync(dst)) continue;
    beforeBytes += fs.statSync(entry.abs).size;
    afterBytes += fs.statSync(dst).size;
    counted += 1;
  }
  if (!counted) return null;
  return {
    width: thumb,
    images: counted,
    beforeKB: beforeBytes / 1024,
    afterKB: afterBytes / 1024,
    savingPct: 100 * (1 - afterBytes / beforeBytes),
  };
}

// ---------------------------------------------------------------------------
// Legacy in-place JPEG trim (opt-in)
// ---------------------------------------------------------------------------

async function optimizeOriginals(target, log) {
  const sharp = loadSharp();
  if (!sharp) throw new Error('--optimize-originals needs sharp; Pillow path is not wired for it');
  if (!target.dir || !fs.existsSync(target.dir)) return;
  const files = fs.readdirSync(target.dir).filter((f) => /\.(jpe?g|png)$/i.test(f));
  let before = 0;
  let after = 0;
  for (const file of files) {
    const fullPath = path.join(target.dir, file);
    const stat = fs.statSync(fullPath);
    before += stat.size;
    try {
      const optimized = await sharp(fs.readFileSync(fullPath))
        .rotate()
        .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82, progressive: true, mozjpeg: true })
        .toBuffer();
      if (optimized.length < stat.size) {
        fs.writeFileSync(fullPath, optimized);
        after += optimized.length;
        log(`  ✓ ${file}: ${(stat.size / 1024).toFixed(0)}KB -> ${(optimized.length / 1024).toFixed(0)}KB`);
      } else {
        after += stat.size;
      }
    } catch (err) {
      after += stat.size;
      log(`  ✗ ${file}: ${err.message}`);
    }
  }
  log(
    `  originals: ${(before / 1048576).toFixed(2)}MB -> ${(after / 1048576).toFixed(2)}MB ` +
      `(-${Math.round((1 - after / (before || 1)) * 100)}%)`,
  );
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { force: false, dryRun: false, optimizeOriginals: false, target: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') args.force = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--optimize-originals') args.optimizeOriginals = true;
    else if (arg === '--target') {
      args.target = argv[i + 1];
      i += 1;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  if (args.target && !TARGETS.some((t) => t.name === args.target)) {
    throw new Error(`--target must be one of ${TARGETS.map((t) => t.name).join(' | ')}`);
  }
  return args;
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const targets = TARGETS.filter((t) => !args.target || t.name === args.target);
  const backend = loadSharp() ? 'sharp' : 'python + Pillow';
  console.log(`Menu image compression — backend: ${backend}${args.dryRun ? ' (dry run)' : ''}`);

  const summaries = [];
  for (const target of targets) {
    if (args.optimizeOriginals) await optimizeOriginals(target, console.log);
    summaries.push(await emitVariants(target, { ...args, log: console.log }));
  }

  console.log('\nResponsive variant summary');
  let failures = 0;
  for (const summary of summaries) {
    const payload = await reportThumbPayload(
      TARGETS.find((t) => t.name === summary.target),
      TARGETS.find((t) => t.name === summary.target).widths,
    );
    console.log(
      `  ${summary.target}: ${summary.generated} new, ${summary.upToDate} current, ` +
        `${summary.skipped.length} skipped, ${(summary.bytes / 1048576).toFixed(2)}MB written` +
        (payload
          ? ` — ${payload.width}px thumb average ${(payload.afterKB / payload.images).toFixed(1)}KB ` +
            `vs ${(payload.beforeKB / payload.images).toFixed(0)}KB original ` +
            `(${payload.savingPct.toFixed(0)}% smaller)`
          : ''),
    );
    failures += summary.failures.length;
    for (const failure of summary.failures.slice(0, 10)) console.log(`    ! ${failure}`);
  }
  console.log(
    `\nGolden rule: originals are untouched. Re-run any time — variants are skipped when newer than ` +
      `their source; use --force to rebuild.`
  );

  if (failures) {
    console.error(`\n${failures} failure(s).`);
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error(`✗ ${err.message}`);
  process.exitCode = 1;
});
