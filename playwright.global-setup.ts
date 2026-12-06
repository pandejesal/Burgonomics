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

/** Newest mtime of any source file below `directory`, or -Infinity if empty. */
function newestSourceMtime(directory: string): number {
  let newest = Number.NEGATIVE_INFINITY;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(absolute));
    else if (entry.isFile()) newest = Math.max(newest, fs.statSync(absolute).mtimeMs);
  }
  return newest;
}

export default function verifyBuildFreshness(config: FullConfig): void {
  for (const distDir of new Set(servedDistDirs(config))) {
    const srcDirRelative = SOURCE_FOR_DIST[distDir];
    if (!srcDirRelative) continue;

    const indexPath = path.resolve(config.rootDir, distDir, 'index.html');
    const sourceDir = path.resolve(config.rootDir, srcDirRelative);
    if (!fs.existsSync(indexPath) || !fs.statSync(indexPath).isFile()) {
      throw new Error(
        `[e2e] Missing build: ${path.relative(config.rootDir, indexPath)}. ` +
          `Build ${srcDirRelative.split('/')[0]} before running Playwright.`,
      );
    }
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      throw new Error(`[e2e] Missing source directory: ${srcDirRelative}. Cannot verify build freshness.`);
    }

    const sourceMtime = newestSourceMtime(sourceDir);
    if (!Number.isFinite(sourceMtime)) {
      throw new Error(`[e2e] No source files under ${srcDirRelative}. Cannot verify build freshness.`);
    }

    const buildMtime = fs.statSync(indexPath).mtimeMs;
    if (buildMtime < sourceMtime) {
      throw new Error(
        `[e2e] Stale build: ${distDir}/index.html (${new Date(buildMtime).toISOString()}) ` +
          `is older than ${srcDirRelative} (${new Date(sourceMtime).toISOString()}). ` +
          `Rebuild ${srcDirRelative.split('/')[0]} before running Playwright.`,
      );
    }
  }
}
