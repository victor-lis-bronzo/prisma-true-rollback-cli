import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { unsupportedPrismaMessage } from '../../src/env/prisma-version.js';

describe('unsupportedPrismaMessage', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ptr-prisma-version-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const install = (version: string): void => {
    mkdirSync(join(dir, 'node_modules', 'prisma'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'prisma', 'package.json'), JSON.stringify({ version }));
  };

  it('accepts Prisma 6', () => {
    install('6.19.3');
    expect(unsupportedPrismaMessage(dir)).toBeUndefined();
  });

  it.each(['7.0.0', '8.0.1'])('refuses Prisma %s', (version) => {
    install(version);
    expect(unsupportedPrismaMessage(dir)).toContain(`Prisma ${version} is not supported`);
  });

  it('finds a hoisted install in a parent directory', () => {
    install('7.10.1');
    const workspace = join(dir, 'packages', 'api');
    mkdirSync(workspace, { recursive: true });
    expect(unsupportedPrismaMessage(workspace)).toContain('7.10.1');
  });
});
