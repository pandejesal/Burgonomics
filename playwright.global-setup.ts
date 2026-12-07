/**
 * Refuses to run Playwright against a build that is older than its source.
 *
 * The webServer commands in playwright.config.ts serve prebuilt `dist/`
 * folders. Without this gate, a passing suite can be measuring code that no
 * longer exists in `src/`. The check is derived from those commands, so a
 * dev-server configuration (no e2e-serve launcher) is left untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FullConfig } from '@playwright/test';

/** Each prebuilt dist served by the config, paired with the source it comes from. */
const SOURCE_FOR_DIST: Readonly<Record<string, string>> = {
  'burgonomics-foundation-core/dist': 'burgonomics-foundation-core/src',
  'burgonomics-partner/dist': 'burgonomics-partner/src',
};

/** Test code never reaches the bundle, so its mtime must not invalidate a build. */
const TEST_FILE = /\.(?:test|spec)(?:\.|$)/i;
const TEST_ONLY_DIRS: ReadonlySet<string> = new Set([
  '__mocks__',
  '__snapshots__',
  '__tests__',
  'e2e',
  'spec',
  'specs',
  'test',
  'tests',
]);

function isShippable(entry: fs.Dirent): boolean {
  return entry.isDirectory()
    ? !TEST_ONLY_DIRS.has(entry.name)
    : entry.isFile() && !TEST_FILE.test(entry.name);
}

function servedDistDirs(config: FullConfig): string[] {
  const rawServers: unknown = config.webServer;
  const servers: unknown[] = Array.isArray(rawServers) ? rawServers : [rawServers];
  return servers.flatMap((server) => {
    if (typeof server !== 'object' || server === null || !('command' in server)) return [];
    const command = server.command;
    if (typeof command !== 'string') return [];
    const match = /e2e-serve\.mjs\s+([^\s]+)/.exec(command);
    return match ? [match[1].replace(/\\/g, '/')] : [];
  });
}

interface NewestFile {
  readonly absolute: string;
  readonly mtimeMs: number;
}

/** Newest file below `directory` accepted by `include`, or null for an empty tree. */
function newestFile(directory: string, include: (entry: fs.Dirent) => boolean): NewestFile | null {
  let newest: NewestFile | null = null;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory() && include(entry)) {
      const candidate = newestFile(absolute, include);
      if (candidate && (!newest || candidate.mtimeMs > newest.mtimeMs)) newest = candidate;
    } else if (entry.isFile() && include(entry)) {
      const mtimeMs = fs.statSync(absolute).mtimeMs;
      if (!newest || mtimeMs > newest.mtimeMs) newest = { absolute, mtimeMs };
    }
  }
  return newest;
}

export default function verifyBuildFreshness(config: FullConfig): void {
  for (const distDir of new Set(servedDistDirs(config))) {
    const srcDirRelative = SOURCE_FOR_DIST[distDir];
    if (!srcDirRelative) continue;

    const indexPath = path.resolve(config.rootDir, distDir, 'index.html');
    const assetsDir = path.resolve(config.rootDir, distDir, 'assets');
    const sourceDir = path.resolve(config.rootDir, srcDirRelative);
    if (!fs.existsSync(indexPath) || !fs.statSync(indexPath).isFile()) {
      throw new Error(
        `[e2e] Missing build: ${path.relative(config.rootDir, indexPath).replace(/\\/g, '/')}. ` +
          `Build ${srcDirRelative.split('/')[0]} before running Playwright.`,
      );
    }
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      throw new Error(`[e2e] Missing source directory: ${srcDirRelative}. Cannot verify build freshness.`);
    }

    const newestSource = newestFile(sourceDir, isShippable);
    if (!newestSource) {
      throw new Error(`[e2e] No source files under ${srcDirRelative}. Cannot verify build freshness.`);
    }

    const indexMtime = fs.statSync(indexPath).mtimeMs;
    // A rebuild can refresh a hashed asset without rewriting index.html, so the
    // build is only as old as its newest artefact (index.html or assets/**).
    const newestAsset =
      fs.existsSync(assetsDir) && fs.statSync(assetsDir).isDirectory()
        ? newestFile(assetsDir, () => true)
        : null;
    const newestBuild =
      newestAsset && newestAsset.mtimeMs > indexMtime
        ? newestAsset
        : { absolute: indexPath, mtimeMs: indexMtime };

    if (newestBuild.mtimeMs < newestSource.mtimeMs) {
      throw new Error(
        `[e2e] Stale build: ${path.relative(config.rootDir, newestBuild.absolute).replace(/\\/g, '/')} ` +
          `(${new Date(newestBuild.mtimeMs).toISOString()}) ` +
          `is older than ${srcDirRelative} (${new Date(newestSource.mtimeMs).toISOString()}). ` +
          `Rebuild ${srcDirRelative.split('/')[0]} before running Playwright.`,
      );
    }
  }
}
