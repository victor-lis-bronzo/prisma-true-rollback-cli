import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FsSnapshotManager } from '../../src/snapshot/fs-snapshot-manager.js';

const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;

describe.skipIf(!canLock)('FsSnapshotManager.restore on a partially deleted folder', () => {
  let root: string | undefined;
  let locked: string | undefined;

  afterEach(() => {
    if (locked) chmodSync(locked, 0o755);
    if (root) rmSync(root, { recursive: true, force: true });
    root = locked = undefined;
  });

  it('falls back to an in-place restore when the folder cannot be removed', async () => {
    root = mkdtempSync(join(tmpdir(), 'ptr-restore-'));
    const folder = join(root, '2024_mig');
    mkdirSync(join(folder, 'locked'), { recursive: true });
    writeFileSync(join(folder, 'migration.sql'), 'CREATE TABLE t (id int);');
    writeFileSync(join(folder, 'locked', 'keep.txt'), 'x');

    const mgr = new FsSnapshotManager();
    const snapshot = await mgr.capture(folder);

    // Simulate a half-finished delete: migration.sql is gone, the rest is stuck.
    rmSync(join(folder, 'migration.sql'));
    locked = join(folder, 'locked');
    chmodSync(locked, 0o555);

    await mgr.restore(folder, snapshot);

    expect(readFileSync(join(folder, 'migration.sql'), 'utf8')).toBe('CREATE TABLE t (id int);');
    expect(existsSync(join(folder, 'locked', 'keep.txt'))).toBe(true);
    expect(await mgr.equals(folder, snapshot)).toBe(true);
  });
});
