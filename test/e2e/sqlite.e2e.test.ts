// Real-project SQLite scenarios (issue #11): safeguards, confirmation handling,
// data in the tables, and consecutive rollbacks. Complements
// test/integration/real-prisma.e2e.test.ts (dry-run + single happy path).

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  MODELS,
  createProject,
  hasPrisma,
  output,
  type Project,
} from './helpers/prisma-project.js';

let proj: Project | undefined;
afterEach(() => {
  proj?.cleanup();
  proj = undefined;
});

interface State {
  proj: Project;
  names: string[]; // migration folder names, oldest first
  dbFile: string;
}

/** A project with `init` (User), `add_post` (Post) and `add_comment` (Comment). */
function setup(nodeEnv: string | null = 'development'): State {
  proj = createProject({ provider: 'sqlite', databaseUrl: 'file:./dev.db', nodeEnv });
  proj.setModels(MODELS.user);
  const init = proj.migrate('init');
  proj.setModels(MODELS.user + MODELS.post);
  const post = proj.migrate('add_post');
  proj.setModels(MODELS.user + MODELS.post + MODELS.comment);
  const comment = proj.migrate('add_comment');
  return { proj, names: [init, post, comment], dbFile: join(proj.dir, 'prisma', 'dev.db') };
}

function withDb<T>(s: State, fn: (db: Database.Database) => T): T {
  const db = new Database(s.dbFile);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const tables = (s: State): string[] =>
  withDb(s, (db) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name != 'sqlite_sequence'").all() as { name: string }[])
      .map((r) => r.name)
      .sort(),
  );

const applied = (s: State): string[] =>
  withDb(s, (db) =>
    (db.prepare('SELECT migration_name FROM _prisma_migrations ORDER BY started_at, migration_name').all() as { migration_name: string }[]).map(
      (r) => r.migration_name,
    ),
  );

function expectUntouched(s: State): void {
  expect(tables(s)).toEqual(['Comment', 'Post', 'User']);
  expect(applied(s)).toEqual(s.names);
  for (const n of s.names) {
    expect(existsSync(join(s.proj.migrationsDir, n, 'migration.sql'))).toBe(true);
  }
}

describe.skipIf(!hasPrisma)('SQLite: real project scenarios (issue #11)', () => {
  it('rejects a target that is not the latest applied migration', () => {
    const s = setup();
    const r = s.proj.cli([s.names[1] as string, '--yes']);
    expect(r.status, output(r)).toBe(1);
    expectUntouched(s);
  }, 240_000);

  it('rejects a migration that does not exist, naming it', () => {
    const s = setup();
    const r = s.proj.cli(['20200101000000_does_not_exist', '--yes']);
    expect(r.status, output(r)).toBe(1);
    expect(output(r)).toContain('20200101000000_does_not_exist');
    expectUntouched(s);
  }, 240_000);

  it('refuses NODE_ENV=production, even with --override', () => {
    const s = setup('production');
    const latest = s.names[2] as string;
    for (const extra of [[], ['--override']]) {
      const r = s.proj.cli([latest, '--yes', ...extra]);
      expect(r.status, output(r)).toBe(1);
      expect(output(r).toLowerCase()).toContain('production');
    }
    expectUntouched(s);
  }, 240_000);

  it('refuses a production-designated target', () => {
    const s = setup();
    const r = s.proj.cli([s.names[2] as string, '--yes'], { env: { PRISMA_ROLLBACK_TARGET: 'production' } });
    expect(r.status, output(r)).toBe(1);
    expectUntouched(s);
  }, 240_000);

  it('blocks an ambiguous environment without --override and allows it with --override', () => {
    const s = setup(null); // NODE_ENV unset, no target designation
    const latest = s.names[2] as string;

    const blocked = s.proj.cli([latest, '--yes']);
    expect(blocked.status, output(blocked)).toBe(1);
    expect(output(blocked)).toContain('--override');
    expectUntouched(s);

    const allowed = s.proj.cli([latest, '--yes', '--override']);
    expect(allowed.status, output(allowed)).toBe(0);
    expect(tables(s)).toEqual(['Post', 'User']);
    expect(applied(s)).toEqual(s.names.slice(0, 2));
  }, 240_000);

  it('declining the confirmation (or closed stdin) exits 0 and changes nothing', () => {
    const s = setup();
    const latest = s.names[2] as string;

    const no = s.proj.cli([latest], { input: 'n\n' });
    expect(no.status, output(no)).toBe(0);
    expectUntouched(s);

    const eof = s.proj.cli([latest], { input: '' });
    expect(eof.status, output(eof)).toBe(0);
    expectUntouched(s);
  }, 240_000);

  it('accepting the interactive confirmation performs the rollback', () => {
    const s = setup();
    const r = s.proj.cli([s.names[2] as string], { input: 'y\n' });
    expect(r.status, output(r)).toBe(0);
    expect(tables(s)).toEqual(['Post', 'User']);
    expect(applied(s)).toEqual(s.names.slice(0, 2));
  }, 240_000);

  it('rolls back with rows in the tables and keeps the rows of surviving tables', () => {
    const s = setup();
    withDb(s, (db) => {
      db.exec("INSERT INTO User (email) VALUES ('a@example.com'), ('b@example.com')");
      db.exec("INSERT INTO Post (title) VALUES ('p1')");
      db.exec("INSERT INTO Comment (body) VALUES ('c1'), ('c2')");
    });
    const r = s.proj.cli([s.names[2] as string, '--yes']);
    expect(r.status, output(r)).toBe(0);
    expect(tables(s)).toEqual(['Post', 'User']);
    withDb(s, (db) => {
      expect((db.prepare('SELECT count(*) AS n FROM User').get() as { n: number }).n).toBe(2);
      expect((db.prepare('SELECT count(*) AS n FROM Post').get() as { n: number }).n).toBe(1);
    });
  }, 240_000);

  it('rolls back twice in a row: after reverting the latest, the previous one becomes the latest', () => {
    const s = setup();
    const [init, post, comment] = s.names as [string, string, string];

    const first = s.proj.cli([comment, '--yes']);
    expect(first.status, output(first)).toBe(0);

    // the one we just reverted is no longer a valid target...
    const stale = s.proj.cli([comment, '--yes']);
    expect(stale.status, output(stale)).toBe(1);

    // ...and the previous one now is.
    const second = s.proj.cli([post, '--yes']);
    expect(second.status, output(second)).toBe(0);

    expect(tables(s)).toEqual(['User']);
    expect(applied(s)).toEqual([init]);
    expect(s.proj.migrationFolders()).toEqual([init]);
    s.proj.prisma(['migrate', 'status']);
  }, 300_000);
});
