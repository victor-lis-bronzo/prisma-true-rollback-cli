#!/usr/bin/env node
// Smoke test of the PUBLISHED artifact (issue #12): pack the tarball exactly as
// `npm publish` would, install it into a clean project like a user would, and
// run the real CLI against a real Prisma/SQLite project.
//
//   npm run test:pack
//
// Needs network access (it installs prisma and better-sqlite3 from the registry).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

let failures = 0;
const check = (ok, message) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${message}`);
  if (!ok) failures += 1;
};
const fatal = (message) => {
  console.error(`\nFATAL: ${message}`);
  process.exit(1);
};

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: win, timeout: 600_000, ...opts });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`, stdout: r.stdout ?? '' };
}
const must = (cmd, args, opts) => {
  const r = run(cmd, args, opts);
  if (r.status !== 0) fatal(`${cmd} ${args.join(' ')} failed:\n${r.out}`);
  return r;
};

const work = mkdtempSync(join(tmpdir(), 'ptr-pack-'));
try {
  // ── 1. Pack (runs `prepare` -> build, like publish does) ────────────────
  const packDir = join(work, 'pack');
  mkdirSync(packDir);
  const packed = must('npm', ['pack', '--json', '--pack-destination', packDir], { cwd: root });
  const info = JSON.parse(packed.stdout.slice(packed.stdout.indexOf('[')))[0];
  const tarball = join(packDir, info.filename);
  console.log(`packed ${info.filename} (${info.files.length} files)`);

  // ── 2. Tarball contents ─────────────────────────────────────────────────
  const paths = info.files.map((f) => f.path);
  const allowed = (p) =>
    p.startsWith('dist/') || ['package.json', 'README.md', 'LICENSE'].includes(p);
  const unexpected = paths.filter((p) => !allowed(p));
  check(unexpected.length === 0, `tarball only has dist/, package.json, README.md, LICENSE${unexpected.length ? ` (unexpected: ${unexpected.join(', ')})` : ''}`);
  for (const needed of ['dist/cli.js', 'dist/index.js', 'package.json', 'README.md', 'LICENSE']) {
    check(paths.includes(needed), `tarball contains ${needed}`);
  }
  check(!paths.some((p) => p.startsWith('src/') || p.startsWith('test/') || p.startsWith('.kiro/')), 'tarball has no src/, test/ or .kiro/');

  // ── 3. Install like a user, WITH optional drivers ───────────────────────
  const prismaRange = pkg.devDependencies.prisma;
  const newProject = (name) => {
    const dir = join(work, name);
    mkdirSync(join(dir, 'prisma'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', private: true }));
    writeFileSync(
      join(dir, 'prisma', 'schema.prisma'),
      `datasource db {\n  provider = "sqlite"\n  url      = env("DATABASE_URL")\n}\ngenerator client {\n  provider = "prisma-client-js"\n}\nmodel User {\n  id    Int    @id @default(autoincrement())\n  email String @unique\n}\n`,
    );
    return dir;
  };
  const env = { ...process.env, NODE_ENV: 'development', DATABASE_URL: 'file:./dev.db' };
  const cli = (dir, args, extra = {}) =>
    run('npx', ['--no-install', 'prisma-true-rollback', ...args], { cwd: dir, env, input: '', ...extra });
  const prisma = (dir, args) => must('npx', ['--no-install', 'prisma', ...args], { cwd: dir, env });

  const full = newProject('with-drivers');
  must('npm', ['install', '--no-audit', '--no-fund', tarball, `prisma@${prismaRange}`, `@prisma/client@${prismaRange}`], { cwd: full });
  check(existsSync(join(full, 'node_modules', '.bin', win ? 'prisma-true-rollback.cmd' : 'prisma-true-rollback')), 'bin is linked in node_modules/.bin');

  const version = cli(full, ['--version']);
  check(version.status === 0 && version.out.includes(pkg.version), `--version prints ${pkg.version}`);

  prisma(full, ['migrate', 'dev', '--name', 'init', '--skip-generate', '--skip-seed']);
  writeFileSync(
    join(full, 'prisma', 'schema.prisma'),
    readFileSync(join(full, 'prisma', 'schema.prisma'), 'utf8') + `model Post {\n  id    Int    @id @default(autoincrement())\n  title String\n}\n`,
  );
  prisma(full, ['migrate', 'dev', '--name', 'add_post', '--skip-generate', '--skip-seed']);
  const migrations = readdirSyncSafe(join(full, 'prisma', 'migrations'));
  const target = migrations.find((n) => n.endsWith('_add_post'));
  if (!target) fatal('add_post migration was not created');

  const dry = cli(full, [target, '--dry-run']);
  check(dry.status === 0 && dry.out.includes('DROP TABLE "Post"'), '--dry-run prints the reverse SQL from the installed package');
  check(existsSync(join(full, 'prisma', 'migrations', target)), '--dry-run leaves the migration folder');

  const real = cli(full, [target, '--yes']);
  check(real.status === 0, `--yes rolls back from the installed package (exit ${real.status})`);
  if (real.status !== 0) console.log(real.out);
  check(!existsSync(join(full, 'prisma', 'migrations', target)), 'migration folder is gone after rollback');

  // ── 4. Install WITHOUT optional drivers: clear message, no stack trace ──
  const bare = newProject('without-drivers');
  must('npm', ['install', '--no-audit', '--no-fund', '--omit=optional', tarball, `prisma@${prismaRange}`], { cwd: bare });
  check(!existsSync(join(bare, 'node_modules', 'better-sqlite3')), 'optional driver really is absent in the bare install');
  const bareVersion = cli(bare, ['--version']);
  check(bareVersion.status === 0 && bareVersion.out.includes(pkg.version), '--version works without any database driver');
  prisma(bare, ['migrate', 'dev', '--name', 'init', '--skip-generate', '--skip-seed']);
  const first = readdirSyncSafe(join(bare, 'prisma', 'migrations')).find((n) => n.endsWith('_init'));
  const noDriver = cli(bare, [first, '--yes']);
  check(noDriver.status !== 0, 'rollback without the driver exits non-zero');
  check(noDriver.out.includes('npm install better-sqlite3'), 'message tells which package to install (better-sqlite3)');
  check(!/\n\s+at /.test(noDriver.out), 'no stack trace is printed');
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nPack smoke test passed.');

function readdirSyncSafe(dir) {
  return existsSync(dir) ? readdirSync(dir) : [];
}
