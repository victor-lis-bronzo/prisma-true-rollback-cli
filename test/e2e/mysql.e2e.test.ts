// End-to-end behavior against a REAL MySQL server and a REAL Prisma project
// (issue #10). MySQL has no transactional DDL, so a destructive rollback could
// leave the schema half-reverted. The CLI therefore refuses to apply the
// reversal on MySQL; these tests pin that contract: the guard fires, NOTHING
// changes (schema, tracking table, migration folder), while read-only paths
// (--dry-run, validation) still work.
//
// Needs a server: `docker compose -f test/docker-compose.yml up -d --wait` and
// TEST_MYSQL_URL=mysql://root:root@localhost:33069/mysql

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTestDatabases, type TestDatabases } from './helpers/databases.js';
import {
  MODELS,
  createProject,
  hasPrisma,
  output,
  requireDbUrl,
  type Project,
} from './helpers/prisma-project.js';

const ADMIN_URL = requireDbUrl('TEST_MYSQL_URL');

let db: TestDatabases | undefined;
let proj: Project | undefined;

afterEach(async () => {
  proj?.cleanup();
  await db?.drop();
  proj = undefined;
  db = undefined;
});

/** Fresh database + project with `init` (User) and `add_post` (Post) applied. */
async function setup(): Promise<{ db: TestDatabases; proj: Project; first: string; second: string }> {
  db = await createTestDatabases('mysql', ADMIN_URL as string);
  proj = createProject({
    provider: 'mysql',
    databaseUrl: db.url,
    shadowDatabaseUrl: db.shadowUrl,
  });
  proj.setModels(MODELS.user);
  const first = proj.migrate('init');
  proj.setModels(MODELS.user + MODELS.post);
  const second = proj.migrate('add_post');
  return { db, proj, first, second };
}

async function expectUntouched(s: { db: TestDatabases; proj: Project; first: string; second: string }): Promise<void> {
  expect(await s.db.tables()).toEqual(['Post', 'User']);
  expect(await s.db.appliedMigrations()).toEqual([s.first, s.second]);
  expect(existsSync(join(s.proj.migrationsDir, s.second, 'migration.sql'))).toBe(true);
}

describe.skipIf(!ADMIN_URL || !hasPrisma)('MySQL: real project (issue #10)', () => {
  it('--yes is refused by the non-transactional-DDL guard and changes nothing', async () => {
    const s = await setup();
    await s.db.exec('INSERT INTO `Post` (title) VALUES (\'keep me\')');

    const r = s.proj.cli([s.second, '--yes']);
    expect(r.status, output(r)).toBe(2);
    expect(output(r)).toMatch(/transactional/i);
    expect(output(r)).toMatch(/mysql/i);

    await expectUntouched(s);
    expect(await s.db.query('SELECT title FROM `Post`')).toEqual([{ title: 'keep me' }]);
  }, 180_000);

  it('--dry-run still previews the reverse SQL without changing anything', async () => {
    const s = await setup();
    const r = s.proj.cli([s.second, '--dry-run']);
    expect(r.status, output(r)).toBe(0);
    expect(output(r)).toContain('DROP TABLE `Post`');
    await expectUntouched(s);
  }, 180_000);

  it('rejects a target that is not the latest applied migration', async () => {
    const s = await setup();
    const r = s.proj.cli([s.first, '--yes']);
    expect(r.status, output(r)).toBe(1);
    await expectUntouched(s);
  }, 180_000);

  it('fails clearly without SHADOW_DATABASE_URL and changes nothing', async () => {
    const s = await setup();
    const r = s.proj.cli([s.second, '--yes'], { env: { SHADOW_DATABASE_URL: undefined } });
    expect(r.status, output(r)).not.toBe(0);
    expect(output(r)).toContain('--shadow-database-url');
    await expectUntouched(s);
  }, 180_000);
});
