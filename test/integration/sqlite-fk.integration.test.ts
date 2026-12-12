// Foreign-key handling of SqliteConnection.transaction (issue #22).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SqliteDriver } from '../../src/drivers/sqlite-driver.js';
import type { Connection } from '../../src/drivers/driver.js';

describe('SqliteConnection.transaction foreign keys', () => {
  let dir: string;
  let file: string;
  let conn: Connection | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ptr-fk-'));
    file = join(dir, 'db.sqlite');
    const db = new Database(file);
    db.exec(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL REFERENCES parent(id) ON DELETE CASCADE);
      INSERT INTO parent (id) VALUES (1), (2);
      INSERT INTO child (pid) VALUES (1), (1), (2);
    `);
    db.close();
  });

  afterEach(async () => {
    await conn?.close();
    conn = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const count = (table: string): number => {
    const db = new Database(file, { readonly: true });
    try {
      return (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    } finally {
      db.close();
    }
  };

  it('dropping and recreating a referenced table does not cascade into children', async () => {
    conn = await new SqliteDriver().connect(`file:${file}`, 5_000);
    await conn.transaction(async (tx) => {
      await tx.exec('CREATE TABLE new_parent (id INTEGER PRIMARY KEY, extra INTEGER DEFAULT 0)');
      await tx.exec('INSERT INTO new_parent (id) SELECT id FROM parent');
      await tx.exec('DROP TABLE parent');
      await tx.exec('ALTER TABLE new_parent RENAME TO parent');
    });
    expect(count('child')).toBe(3);
    expect(count('parent')).toBe(2);
  });

  it('rolls back when the transaction would leave a NEW foreign key violation', async () => {
    conn = await new SqliteDriver().connect(`file:${file}`, 5_000);
    await expect(
      conn.transaction(async (tx) => {
        await tx.exec('DELETE FROM parent WHERE id = 2'); // child (pid=2) now dangles
      }),
    ).rejects.toThrow(/foreign key violation/i);
    expect(count('parent')).toBe(2);
    expect(count('child')).toBe(3);
  });

  it('keeps working after a committed and after a failed transaction', async () => {
    conn = await new SqliteDriver().connect(`file:${file}`, 5_000);
    await conn.transaction(async (tx) => {
      await tx.exec('INSERT INTO parent (id) VALUES (3)');
    });
    await expect(
      conn.transaction(async (tx) => {
        await tx.exec('INSERT INTO nope VALUES (1)');
      }),
    ).rejects.toThrow();
    await expect(
      conn.transaction(async (tx) => {
        await tx.exec('SELECT 1');
      }),
    ).resolves.toBeUndefined();
    expect(count('parent')).toBe(3);
  });
});
