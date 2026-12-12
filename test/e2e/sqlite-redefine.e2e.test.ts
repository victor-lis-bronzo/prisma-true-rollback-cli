// SQLite cannot ALTER most column changes, so Prisma emits "RedefineTables"
// (PRAGMA foreign_keys=OFF; create new table; copy rows; drop old; rename).
// Rolling back such a migration must not lose or null out rows of tables that
// reference the redefined one.

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { createProject, hasPrisma, output, type Project } from './helpers/prisma-project.js';

let proj: Project | undefined;
let lockedDir: string | undefined;
afterEach(() => {
  if (lockedDir) {
    try {
      chmodSync(lockedDir, 0o755);
    } catch {
      /* gone */
    }
    lockedDir = undefined;
  }
  proj?.cleanup();
  proj = undefined;
});

const schema = (userExtra: string): string => `model User {
  id    Int    @id @default(autoincrement())
  email String @unique
${userExtra}  posts Post[]
}

model Post {
  id     Int    @id @default(autoincrement())
  title  String
  userId Int
  user   User   @relation(fields: [userId], references: [id], onDelete: Cascade)
}
`;

describe.skipIf(!hasPrisma)('SQLite: RedefineTables reversal keeps referencing rows', () => {
  it('rolling back an added NOT NULL column keeps users AND their posts', () => {
    proj = createProject({ provider: 'sqlite', databaseUrl: 'file:./dev.db' });
    proj.setModels(schema(''));
    proj.migrate('init');
    const dbFile = join(proj.dir, 'prisma', 'dev.db');
    const db = new Database(dbFile);
    db.exec("INSERT INTO User (email) VALUES ('a@example.com'), ('b@example.com')");
    db.exec("INSERT INTO Post (title, userId) VALUES ('p1', 1), ('p2', 1), ('p3', 2)");
    db.close();

    proj.setModels(schema('  age   Int    @default(7)\n'));
    const second = proj.migrate('add_age');
    expect(proj.readMigrationSql(second)).toContain('PRAGMA foreign_keys=OFF'); // really a redefine

    const r = proj.cli([second, '--yes']);
    expect(r.status, output(r)).toBe(0);

    const after = new Database(dbFile, { readonly: true });
    try {
      expect(after.prepare('SELECT email FROM User ORDER BY id').all()).toEqual([
        { email: 'a@example.com' },
        { email: 'b@example.com' },
      ]);
      expect(after.prepare('SELECT title, userId FROM Post ORDER BY id').all()).toEqual([
        { title: 'p1', userId: 1 },
        { title: 'p2', userId: 1 },
        { title: 'p3', userId: 2 },
      ]);
      const cols = (after.prepare("PRAGMA table_info('User')").all() as { name: string }[]).map((c) => c.name);
      expect(cols).not.toContain('age');
    } finally {
      after.close();
    }
  }, 240_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'recovery (forward redefine replayed) also keeps users AND posts, and re-adds the column',
    () => {
      proj = createProject({ provider: 'sqlite', databaseUrl: 'file:./dev.db' });
      proj.setModels(schema(''));
      proj.migrate('init');
      const dbFile = join(proj.dir, 'prisma', 'dev.db');
      const db = new Database(dbFile);
      db.exec("INSERT INTO User (email) VALUES ('a@example.com')");
      db.exec("INSERT INTO Post (title, userId) VALUES ('p1', 1), ('p2', 1)");
      db.close();
      proj.setModels(schema('  age   Int    @default(7)\n'));
      const second = proj.migrate('add_age');

      const locked = join(proj.migrationsDir, second, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'keep.txt'), 'x');
      lockedDir = locked;
      chmodSync(locked, 0o555);

      const r = proj.cli([second, '--yes']);
      expect(r.status, output(r)).toBe(1);
      expect(output(r)).toMatch(/prior state was fully restored/i);

      const after = new Database(dbFile, { readonly: true });
      try {
        expect((after.prepare('SELECT count(*) AS n FROM User').get() as { n: number }).n).toBe(1);
        expect((after.prepare('SELECT count(*) AS n FROM Post').get() as { n: number }).n).toBe(2);
        const cols = (after.prepare("PRAGMA table_info('User')").all() as { name: string }[]).map((c) => c.name);
        expect(cols).toContain('age');
      } finally {
        after.close();
      }
    },
    240_000,
  );
});
