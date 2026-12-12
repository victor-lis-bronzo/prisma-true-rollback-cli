// Edge cases on a real PostgreSQL server: SQL the naive statement splitter
// could mangle, non-default schemas and URLs with special characters.

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createTestDatabases, type TestDatabases } from './helpers/databases.js';
import { MODELS, createProject, hasPrisma, output, requireDbUrl, type Project } from './helpers/prisma-project.js';

const ADMIN_URL = requireDbUrl('TEST_POSTGRES_URL');

let db: TestDatabases | undefined;
let proj: Project | undefined;
let lockedDir: string | undefined;
afterEach(async () => {
  if (lockedDir) {
    try {
      chmodSync(lockedDir, 0o755);
    } catch {
      /* gone */
    }
    lockedDir = undefined;
  }
  proj?.cleanup();
  await db?.drop();
  proj = undefined;
  db = undefined;
});

const userModel = (def: string): string => `model User {
  id   Int    @id @default(autoincrement())
  role String @default("${def}")
}
`;

describe.skipIf(!ADMIN_URL || !hasPrisma)('PostgreSQL: edge cases', () => {
  it('reverse SQL containing ";" and "--" inside a string literal is applied intact', async () => {
    db = await createTestDatabases('postgresql', ADMIN_URL as string);
    proj = createProject({ provider: 'postgresql', databaseUrl: db.url, shadowDatabaseUrl: db.shadowUrl });
    const tricky = 'a;b -- c';
    proj.setModels(userModel(tricky));
    const first = proj.migrate('init');
    proj.setModels(userModel('plain'));
    const second = proj.migrate('change_default');

    // The reverse of `change_default` must restore the tricky default verbatim.
    const dry = proj.cli([second, '--dry-run']);
    expect(dry.status, output(dry)).toBe(0);
    expect(output(dry)).toContain(`'${tricky}'`);

    const r = proj.cli([second, '--yes']);
    expect(r.status, output(r)).toBe(0);
    const rows = await db.query(
      `SELECT column_default FROM information_schema.columns WHERE table_name = 'User' AND column_name = 'role'`,
    );
    expect(String(rows[0]?.column_default)).toContain(tricky);
    expect(await db.appliedMigrations()).toEqual([first]);
  }, 180_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'recovery replays forward SQL containing ";", "--" and a DO $$ block intact',
    async () => {
      db = await createTestDatabases('postgresql', ADMIN_URL as string);
      proj = createProject({ provider: 'postgresql', databaseUrl: db.url, shadowDatabaseUrl: db.shadowUrl });
      proj.setModels(MODELS.user);
      proj.migrate('init');
      proj.setModels(MODELS.user + MODELS.post);
      const second = proj.migrateWithSql(
        'add_post_seeded',
        `INSERT INTO "Post" ("title") VALUES ('x;y -- z');\nDO $$ BEGIN PERFORM 1; PERFORM 2; END $$;`,
      );
      expect(await db.query(`SELECT title FROM "Post"`)).toEqual([{ title: 'x;y -- z' }]);

      // Make the folder delete fail after the reversal commits -> recovery replays forward SQL.
      const locked = join(proj.migrationsDir, second, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'keep.txt'), 'x');
      lockedDir = locked;
      chmodSync(locked, 0o555);

      const r = proj.cli([second, '--yes']);
      expect(r.status, output(r)).toBe(1);
      expect(await db.tables()).toEqual(['Post', 'User']);
      expect(await db.appliedMigrations()).toHaveLength(2);
      expect(await db.query(`SELECT title FROM "Post"`)).toEqual([{ title: 'x;y -- z' }]);
    },
    240_000,
  );

  it('works with a non-default schema (?schema=app)', async () => {
    db = await createTestDatabases('postgresql', ADMIN_URL as string);
    proj = createProject({
      provider: 'postgresql',
      databaseUrl: `${db.url}?schema=app`,
      shadowDatabaseUrl: `${db.shadowUrl}?schema=app`,
    });
    proj.setModels(MODELS.user);
    const first = proj.migrate('init');
    proj.setModels(MODELS.user + MODELS.post);
    const second = proj.migrate('add_post');

    const r = proj.cli([second, '--yes']);
    expect(r.status, output(r)).toBe(0);
    const tables = await db.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'app' ORDER BY 1`,
    );
    expect(tables.map((t) => t.table_name)).toEqual(['User', '_prisma_migrations']);
    const applied = await db.query(`SELECT migration_name FROM app._prisma_migrations`);
    expect(applied).toEqual([{ migration_name: first }]);
  }, 240_000);

  it('handles a URL-encoded password with special characters and never prints it', async () => {
    db = await createTestDatabases('postgresql', ADMIN_URL as string);
    const rawPassword = 'p@ss:w/rd#1&x';
    const encoded = encodeURIComponent(rawPassword);
    await db.exec(`CREATE ROLE ptr_special LOGIN SUPERUSER PASSWORD '${rawPassword}'`);
    try {
      const withUser = (url: string): string => {
        const u = new URL(url);
        u.username = 'ptr_special';
        u.password = encoded;
        return u.toString();
      };
      proj = createProject({
        provider: 'postgresql',
        databaseUrl: withUser(db.url),
        shadowDatabaseUrl: withUser(db.shadowUrl),
      });
      proj.setModels(MODELS.user);
      const first = proj.migrate('init');
      proj.setModels(MODELS.user + MODELS.post);
      const second = proj.migrate('add_post');

      const dry = proj.cli([second, '--dry-run', '--verbose']);
      expect(dry.status, output(dry)).toBe(0);
      for (const secret of [rawPassword, encoded, 'p%40ss']) {
        expect(output(dry)).not.toContain(secret);
      }

      const r = proj.cli([second, '--yes', '--verbose']);
      expect(r.status, output(r)).toBe(0);
      for (const secret of [rawPassword, encoded, 'p%40ss']) {
        expect(output(r)).not.toContain(secret);
      }
      expect(await db.appliedMigrations()).toEqual([first]);
    } finally {
      proj?.cleanup();
      proj = undefined;
      await db.drop();
      await dropRole(ADMIN_URL as string);
      db = undefined;
    }
  }, 240_000);
});

async function dropRole(adminUrl: string): Promise<void> {
  const { default: pg } = await import('pg');
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('DROP ROLE IF EXISTS ptr_special');
  } finally {
    await c.end();
  }
}
