// Build a REAL Prisma project in a temp dir (no stubs): a schema, real
// migrations created by `prisma migrate dev`, and the CLI wired in through the
// `node_modules/.bin` symlink exactly like `npm install` would do.

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PRISMA_JS = join(REPO_ROOT, 'node_modules', 'prisma', 'build', 'index.js');
const CLI_JS = join(REPO_ROOT, 'dist', 'cli.js');

export const hasPrisma = existsSync(PRISMA_JS);

export type Provider = 'sqlite' | 'postgresql' | 'mysql';

/** Models used by the scenarios. Each is appended to the schema in turn. */
export const MODELS = {
  user: `model User {
  id    Int    @id @default(autoincrement())
  email String @unique
}
`,
  post: `model Post {
  id    Int    @id @default(autoincrement())
  title String
}
`,
  comment: `model Comment {
  id   Int    @id @default(autoincrement())
  body String
}
`,
  /** Enum + a table with a foreign key to User (Postgres/MySQL flavoured). */
  orderWithFk: `enum Status {
  OPEN
  CLOSED
}

model Order {
  id     Int    @id @default(autoincrement())
  status Status @default(OPEN)
  userId Int
  user   User   @relation(fields: [userId], references: [id])
}
`,
  /** Same as orderWithFk but the back-relation is declared on User. */
  userWithOrders: `model User {
  id     Int     @id @default(autoincrement())
  email  String  @unique
  orders Order[]
}
`,
} as const;

export interface ProjectOptions {
  provider: Provider;
  databaseUrl: string;
  shadowDatabaseUrl?: string;
  /** Value of NODE_ENV for the CLI (default `development`). */
  nodeEnv?: string | null;
  /** Extra env vars for the CLI only. */
  extraEnv?: NodeJS.ProcessEnv;
}

export interface Project {
  dir: string;
  schemaPath: string;
  migrationsDir: string;
  /** Replace the models section of schema.prisma. */
  setModels(models: string): void;
  /** Run the project's Prisma CLI; throws on a non-zero exit. */
  prisma(args: string[]): void;
  /** `prisma migrate dev --name <name>`; returns the created folder name. */
  migrate(name: string): string;
  /** Like `migrate`, but appends `extraSql` to the generated migration.sql before applying it. */
  migrateWithSql(name: string, extraSql: string): string;
  /** Run the CLI through the node_modules/.bin symlink (stdin closed or `input`). */
  cli(args: string[], opts?: { input?: string; env?: NodeJS.ProcessEnv; timeout?: number }): SpawnSyncReturns<string>;
  /** Migration folder names on disk, oldest first. */
  migrationFolders(): string[];
  latest(): string;
  readMigrationSql(folder: string): string;
  cleanup(): void;
}

function header(provider: Provider, shadow: boolean): string {
  return `datasource db {
  provider = "${provider}"
  url      = env("DATABASE_URL")${shadow ? '\n  shadowDatabaseUrl = env("SHADOW_DATABASE_URL")' : ''}
}
generator client {
  provider = "prisma-client-js"
}
`;
}

export function createProject(opts: ProjectOptions): Project {
  const dir = mkdtempSync(join(tmpdir(), `ptr-${opts.provider}-`));
  const prismaDir = join(dir, 'prisma');
  mkdirSync(prismaDir);
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  for (const dep of ['prisma', '@prisma']) {
    symlinkSync(join(REPO_ROOT, 'node_modules', dep), join(dir, 'node_modules', dep), 'junction');
  }
  symlinkSync(CLI_JS, join(dir, 'node_modules', '.bin', 'prisma-true-rollback'));

  const schemaPath = join(prismaDir, 'schema.prisma');
  const migrationsDir = join(prismaDir, 'migrations');
  const hasShadow = opts.shadowDatabaseUrl !== undefined;

  const env = (nodeEnv: string | null | undefined): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: opts.databaseUrl };
    delete e.SHADOW_DATABASE_URL;
    delete e.PRISMA_ROLLBACK_TARGET;
    delete e.DATABASE_TARGET;
    if (hasShadow) e.SHADOW_DATABASE_URL = opts.shadowDatabaseUrl;
    if (nodeEnv === null) delete e.NODE_ENV;
    else e.NODE_ENV = nodeEnv ?? 'development';
    return { ...e, ...opts.extraEnv };
  };

  const prisma = (args: string[]): void => {
    const r = spawnSync(process.execPath, [PRISMA_JS, ...args], {
      cwd: dir,
      env: env('development'),
      encoding: 'utf8',
      timeout: 120_000,
    });
    if (r.status !== 0) {
      throw new Error(`prisma ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
    }
  };

  const folders = (): string[] =>
    existsSync(migrationsDir)
      ? readdirSync(migrationsDir)
          .filter((n) => /^\d{14}_/.test(n))
          .sort()
      : [];

  const project: Project = {
    dir,
    schemaPath,
    migrationsDir,
    setModels(models) {
      writeFileSync(schemaPath, header(opts.provider, hasShadow) + models);
    },
    prisma,
    migrate(name) {
      const before = new Set(folders());
      prisma(['migrate', 'dev', '--name', name, '--skip-generate', '--skip-seed']);
      const created = folders().filter((f) => !before.has(f));
      if (created.length !== 1) {
        throw new Error(`expected exactly one new migration, got: ${created.join(', ')}`);
      }
      return created[0] as string;
    },
    migrateWithSql(name, extraSql) {
      const before = new Set(folders());
      prisma(['migrate', 'dev', '--create-only', '--name', name, '--skip-generate', '--skip-seed']);
      const created = folders().filter((f) => !before.has(f));
      if (created.length !== 1) {
        throw new Error(`expected exactly one new migration, got: ${created.join(', ')}`);
      }
      const file = join(migrationsDir, created[0] as string, 'migration.sql');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n${extraSql}\n`);
      prisma(['migrate', 'dev', '--skip-generate', '--skip-seed']);
      return created[0] as string;
    },
    cli(args, o = {}) {
      return spawnSync(
        process.execPath,
        [join(dir, 'node_modules', '.bin', 'prisma-true-rollback'), ...args],
        {
          cwd: dir,
          env: { ...env(opts.nodeEnv), ...o.env },
          input: o.input ?? '',
          encoding: 'utf8',
          timeout: o.timeout ?? 90_000,
        },
      );
    },
    migrationFolders: folders,
    latest() {
      const all = folders();
      const last = all[all.length - 1];
      if (last === undefined) throw new Error('no migrations on disk');
      return last;
    },
    readMigrationSql(folder) {
      return readFileSync(join(migrationsDir, folder, 'migration.sql'), 'utf8');
    },
    cleanup() {
      removeDir(dir);
    },
  };
  return project;
}

/**
 * Remove a temp directory. On Windows a just-exited Prisma child can still hold
 * the directory for a moment (EBUSY/EPERM), so retry with a backoff and never
 * fail a test only because a temp directory could not be removed.
 */
export function removeDir(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  } catch (err) {
    if (process.platform !== 'win32') throw err;
  }
}

/** stdout + stderr of a CLI run, for assertion messages. */
export function output(r: SpawnSyncReturns<string>): string {
  return `${r.stdout}\n${r.stderr}`;
}

/**
 * Fail loudly (instead of silently skipping) when a CI job declares that the
 * real-database tests are mandatory but no server URL was provided.
 */
export function requireDbUrl(varName: string): string | undefined {
  const url = process.env[varName];
  if (process.env.REQUIRE_DB_E2E === '1' && (url === undefined || url === '')) {
    throw new Error(`REQUIRE_DB_E2E=1 but ${varName} is not set: refusing to skip the real-database e2e tests.`);
  }
  return url === '' ? undefined : url;
}
