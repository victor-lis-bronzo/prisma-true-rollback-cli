// End-to-end rollback against a REAL PostgreSQL server and a REAL Prisma
// project (issue #9). No stubs: migrations come from `prisma migrate dev`, the
// reverse SQL from `prisma migrate diff` with a shadow database, and the CLI is
// run through the node_modules/.bin symlink.
//
// Needs a server: `docker compose -f test/docker-compose.yml up -d --wait` and
// TEST_POSTGRES_URL=postgresql://postgres:postgres@localhost:54329/postgres

import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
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

const ADMIN_URL = requireDbUrl('TEST_POSTGRES_URL');
const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0;

let db: TestDatabases | undefined;
let proj: Project | undefined;
let lockedDir: string | undefined;

afterEach(async () => {
  if (lockedDir) {
    try {
      chmodSync(lockedDir, 0o755);
    } catch {
      /* already gone */
    }
    lockedDir = undefined;
  }
  proj?.cleanup();
  await db?.drop();
  proj = undefined;
  db = undefined;
});

/** A fresh database + project with two applied migrations (`init`, then `second`). */
async function setup(opts: {
  secondModels: string;
  secondName: string;
  firstModels?: string;
  nodeEnv?: string | null;
}): Promise<{ db: TestDatabases; proj: Project; first: string; second: string }> {
  db = await createTestDatabases('postgresql', ADMIN_URL as string);
  proj = createProject({
    provider: 'postgresql',
    databaseUrl: db.url,
    shadowDatabaseUrl: db.shadowUrl,
    nodeEnv: opts.nodeEnv,
  });
  proj.setModels(opts.firstModels ?? MODELS.user);
  const first = proj.migrate('init');
  proj.setModels(opts.secondModels);
  const second = proj.migrate(opts.secondName);
  return { db, proj, first, second };
}

describe.skipIf(!ADMIN_URL || !hasPrisma)('PostgreSQL: real rollback (issue #9)', () => {
  it('--yes removes the table, the tracking row and the folder, keeps older data', async () => {
    const s = await setup({ secondModels: MODELS.user + MODELS.post, secondName: 'add_post' });
    await s.db.exec(`INSERT INTO "User" (email) VALUES ('a@example.com')`);
    await s.db.exec(`INSERT INTO "Post" (title) VALUES ('hello')`);

    const r = s.proj.cli([s.second, '--yes']);
    expect(r.status, output(r)).toBe(0);

    expect(await s.db.tables()).toEqual(['User']);
    expect(await s.db.appliedMigrations()).toEqual([s.first]);
    expect(existsSync(join(s.proj.migrationsDir, s.second))).toBe(false);
    // data of the surviving table is untouched
    expect(await s.db.query(`SELECT email FROM "User"`)).toEqual([{ email: 'a@example.com' }]);
  }, 180_000);

  it('leaves Prisma consistent: migrate status is clean and the migration can be re-created', async () => {
    const s = await setup({ secondModels: MODELS.user + MODELS.post, secondName: 'add_post' });
    const r = s.proj.cli([s.second, '--yes']);
    expect(r.status, output(r)).toBe(0);

    s.proj.prisma(['migrate', 'status']); // throws if Prisma sees drift/missing migrations
    const again = s.proj.migrate('add_post_again');
    expect(again).not.toBe(s.second);
    expect(await s.db.tables()).toEqual(['Post', 'User']);
  }, 240_000);

  it('--dry-run (no --yes, stdin closed) prints the reverse SQL and changes nothing', async () => {
    const s = await setup({ secondModels: MODELS.user + MODELS.post, secondName: 'add_post' });
    const r = s.proj.cli([s.second, '--dry-run']);
    expect(r.status, output(r)).toBe(0);
    expect(output(r)).toContain('DROP TABLE "public"."Post"');

    expect(await s.db.tables()).toEqual(['Post', 'User']);
    expect(await s.db.appliedMigrations()).toEqual([s.first, s.second]);
    expect(existsSync(join(s.proj.migrationsDir, s.second))).toBe(true);
  }, 180_000);

  it('--verbose --dry-run never prints the database or shadow credentials', async () => {
    const s = await setup({ secondModels: MODELS.user + MODELS.post, secondName: 'add_post' });
    const r = s.proj.cli([s.second, '--dry-run', '--verbose']);
    expect(r.status, output(r)).toBe(0);
    expect(output(r)).toContain('Prisma engine command: prisma migrate diff'); // the engine command IS shown...
    expect(output(r)).not.toContain('postgres:postgres@'); // ...with the password redacted
    expect(output(r)).not.toContain(':postgres@');
  }, 180_000);

  it('reverts an enum and a table with a foreign key', async () => {
    const s = await setup({
      firstModels: MODELS.user,
      secondModels: MODELS.userWithOrders + MODELS.orderWithFk,
      secondName: 'add_order',
    });
    expect(await s.db.tables()).toEqual(['Order', 'User']);
    await s.db.exec(`INSERT INTO "User" (email) VALUES ('a@example.com')`);

    const r = s.proj.cli([s.second, '--yes']);
    expect(r.status, output(r)).toBe(0);

    expect(await s.db.tables()).toEqual(['User']);
    expect(await s.db.query(`SELECT typname FROM pg_type WHERE typname = 'Status'`)).toEqual([]);
    expect(await s.db.appliedMigrations()).toEqual([s.first]);
  }, 180_000);

  it('is atomic: a failing reverse statement leaves database, tracking row and folder intact', async () => {
    const s = await setup({
      secondModels: MODELS.user + MODELS.post + MODELS.comment,
      secondName: 'add_post_comment',
    });
    // A view outside Prisma's knowledge depends on Post, so DROP TABLE "Post" fails.
    await s.db.exec(`CREATE VIEW post_titles AS SELECT title FROM "Post"`);

    const r = s.proj.cli([s.second, '--yes']);
    expect(r.status, output(r)).toBe(2);
    expect(output(r)).toMatch(/other objects depend on it/);

    expect(await s.db.tables()).toEqual(['Comment', 'Post', 'User']);
    expect(await s.db.appliedMigrations()).toEqual([s.first, s.second]);
    expect(existsSync(join(s.proj.migrationsDir, s.second, 'migration.sql'))).toBe(true);
    expect(await s.db.query(`SELECT viewname FROM pg_views WHERE viewname = 'post_titles'`)).toHaveLength(1);
  }, 180_000);

  it.skipIf(!canChmod)(
    'recovery after a post-commit folder failure restores the database and tracking row and reports the folder honestly',
    async () => {
      const s = await setup({ secondModels: MODELS.user + MODELS.post, secondName: 'add_post' });
      // A read-only sub-directory inside the migration folder: the reversal
      // commits, then deleting the folder fails part-way. The snapshot manager
      // also removes the folder before restoring it, so the folder itself
      // cannot be restored here: the CLI must say so instead of claiming success.
      const locked = join(s.proj.migrationsDir, s.second, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'keep.txt'), 'x');
      lockedDir = locked;
      chmodSync(locked, 0o555);

      const r = s.proj.cli([s.second, '--yes']);
      expect(r.status, output(r)).toBe(1);
      expect(output(r)).toMatch(/could NOT fully restore/);
      expect(output(r)).toContain('migrationFolder');
      expect(output(r)).toContain('Manual steps');
      // only the folder is reported as unrestored: DB and tracking row came back
      expect(output(r)).not.toMatch(/- (database|trackingRecord)/);

      expect(await s.db.tables()).toEqual(['Post', 'User']);
      expect(await s.db.appliedMigrations()).toEqual([s.first, s.second]);
    },
    180_000,
  );

  it('fails clearly without SHADOW_DATABASE_URL and changes nothing', async () => {
    const s = await setup({ secondModels: MODELS.user + MODELS.post, secondName: 'add_post' });
    const r = s.proj.cli([s.second, '--yes'], { env: { SHADOW_DATABASE_URL: undefined } });
    expect(r.status, output(r)).not.toBe(0);
    expect(output(r)).toContain('--shadow-database-url');

    expect(await s.db.tables()).toEqual(['Post', 'User']);
    expect(await s.db.appliedMigrations()).toEqual([s.first, s.second]);
    expect(existsSync(join(s.proj.migrationsDir, s.second))).toBe(true);
  }, 180_000);
});
