/**
 * Prisma version check. Reverse SQL is produced with
 * `prisma migrate diff --from-url`, which Prisma 7 removed, so newer installs
 * are refused up front with a clear message.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** The newest Prisma major version the CLI works with. */
export const SUPPORTED_PRISMA_MAJOR = 6;

/**
 * Version of the Prisma installed for the project, looking in `projectDir` and
 * its parents (hoisted monorepo installs). `undefined` when it cannot be told.
 */
export function findPrismaVersion(projectDir: string): string | undefined {
  let dir = resolve(projectDir);
  for (;;) {
    const manifest = join(dir, 'node_modules', 'prisma', 'package.json');
    if (existsSync(manifest)) {
      try {
        const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown };
        return typeof version === 'string' ? version : undefined;
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** The error to show when the project's Prisma is too new, else `undefined`. */
export function unsupportedPrismaMessage(projectDir: string): string | undefined {
  const version = findPrismaVersion(projectDir);
  if (version === undefined || Number.parseInt(version, 10) <= SUPPORTED_PRISMA_MAJOR) {
    return undefined;
  }
  return (
    `Prisma ${version} is not supported: this tool needs Prisma ${SUPPORTED_PRISMA_MAJOR} or earlier, ` +
    'because newer versions removed "prisma migrate diff --from-url". No changes were made.'
  );
}
