# Prisma True Rollback CLI

An unofficial command-line extension for the Prisma ecosystem that performs a **true, destructive rollback** of the most recently applied Prisma migration in **development environments**.

Prisma follows a strict "roll-forward" philosophy and offers no practical native support for reverting migrations. When you apply a migration locally and then spot a modeling flaw, the native flow forces you to create a *new* corrective migration — polluting your repository history and CI/CD pipeline. This tool erases the trace of an unwanted migration from both the database and the file system, while keeping Prisma's migration tracking internally consistent.

> ⚠️ **This is a destructive, development-only tool.** It permanently deletes schema changes, the `_prisma_migrations` record, and the migration folder. It refuses to run against production and includes safeguards, atomic execution, and compensating recovery so a partial failure never leaves your project half-reverted.

## Requirements

- **Prisma 6 or earlier.** Prisma 7 removed `prisma migrate diff --from-url`, which this tool relies on; on a newer Prisma the CLI stops with a message and changes nothing.
- Node.js 18 or later. For SQLite, Node.js 22 is recommended: on 24 the client is compiled during install, which needs a C/C++ build toolchain (see [Using it with SQLite](#using-it-with-sqlite)).

## How it works

The CLI orchestrates a fixed, ordered sequence:

1. **Generate reverse SQL** — invokes the Prisma engine (`prisma migrate diff`) as a child process to compute the SQL that undoes the target migration.
2. **Capture a pre-operation snapshot** — records the tracking-table row and the full migration folder contents (used for recovery).
3. **Apply the reversal atomically** — runs the reverse SQL and deletes the `_prisma_migrations` record inside a single database transaction.
4. **Delete the migration folder** — physically removes the migration folder from `prisma/migrations/`.

If any step fails after the point of no return, **compensating recovery** restores the database and the migration folder to their prior state.

## Installation & usage

The tool is invoked via `npx` from the root of your Prisma project (where your `prisma/schema.prisma` and `DATABASE_URL` live). The package is `prisma-true-rollback-cli`; the command it installs is `prisma-true-rollback`:

```bash
npx prisma-true-rollback-cli <migration-name> [flags]
```

`<migration-name>` is the timestamped folder name of the migration under `prisma/migrations/` — and it must be the **most recently applied** migration.

SQLite users should install it in the project instead, as described below.

### Using it with SQLite

The SQLite client (`better-sqlite3`) is a native module that needs its install script to run, which a one-off `npx` run does not do on npm 12. Install the CLI in your project:

```bash
npm install -D prisma-true-rollback-cli
```

On npm 12, also allow the script and build the module:

```bash
npm install-scripts approve better-sqlite3
npm rebuild better-sqlite3
```

Then run the installed command:

```bash
npx prisma-true-rollback <migration-name> [flags]
```

### CLI commands & flags

| Command / Flag        | Alias | Description                                                                                       |
| --------------------- | ----- | ------------------------------------------------------------------------------------------------- |
| `<migration-name>`    | —     | The target migration to roll back. Must be the most recently applied migration. Exactly one required. |
| `--dry-run`           | —     | Print the generated reverse SQL and exit **without making any change** to the database or files. Never prompts.  |
| `--yes`               | `-y`  | Skip the interactive confirmation prompt (non-interactive mode).                                  |
| `--override`          | —     | Authorize the rollback when the environment cannot be determined to be a development environment. |
| `--verbose`           | —     | Print executed database statements and the invoked Prisma engine command (credentials redacted).  |
| `--version`           | `-v`  | Print the CLI version and exit.                                                                   |

### Examples

| Goal                                                   | Command                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------- |
| Preview the reverse SQL without changing anything      | `npx prisma-true-rollback-cli 20240101120000_add_users --dry-run`   |
| Roll back the latest migration (with confirmation)     | `npx prisma-true-rollback-cli 20240101120000_add_users`             |
| Roll back without the interactive prompt               | `npx prisma-true-rollback-cli 20240101120000_add_users --yes`       |
| Roll back in an ambiguous environment, with verbose logs| `npx prisma-true-rollback-cli 20240101120000_add_users --override --verbose` |
| Check the installed version                            | `npx prisma-true-rollback-cli --version`                            |

### Safeguards & exit codes

- Refuses to run when a **production indicator** is detected (`NODE_ENV=production` or a production-designated connection target).
- Blocks **ambiguous** environments unless `--override` is supplied.
- Requires interactive confirmation unless `--yes` is passed; declining (or a 60s timeout) exits cleanly with **no changes**.
- Exit code `0` on success or a safe no-op (dry-run, declined confirmation); non-zero on validation, configuration, execution, or recovery outcomes.

## Development

Clone the repo and install dependencies, then use the npm scripts below:

| Script                | Command             | Description                                              |
| --------------------- | ------------------- | -------------------------------------------------------- |
| Build                 | `npm run build`     | Compile TypeScript to `dist/`.                           |
| Type-check            | `npm run typecheck` | Run the TypeScript compiler with no emit.                |
| Test                  | `npm test`          | Run the full test suite once (Vitest).                   |
| Test (watch)          | `npm run test:watch`| Run the test suite in watch mode.                        |
| Lint                  | `npm run lint`      | Lint the TypeScript sources with ESLint.                 |

The test suite includes unit tests, integration tests (real SQLite, a stubbed Prisma engine child process, and an end-to-end entrypoint run), and **19 correctness properties** validated with property-based testing (`fast-check`).

### End-to-end tests against real databases

`test/e2e/` drives the real CLI against real Prisma projects (migrations created by `prisma migrate dev`, reverse SQL from `prisma migrate diff`) on SQLite, PostgreSQL and MySQL. The PostgreSQL and MySQL suites are skipped unless a server URL is provided:

```bash
docker compose -f test/docker-compose.yml up -d --wait   # or: npm run test:e2e:db
export TEST_POSTGRES_URL=postgresql://postgres:postgres@localhost:54329/postgres
export TEST_MYSQL_URL=mysql://root:root@localhost:33069/mysql
npm test
docker compose -f test/docker-compose.yml down -v
```

The URLs are admin URLs: every test creates (and drops) its own main and shadow databases. Set `REQUIRE_DB_E2E=1` to make the suites fail instead of skipping when a URL is missing (CI does this).

### Testing the published package

```bash
npm run test:pack
```

Packs the tarball exactly as `npm publish` would, checks its contents, installs it into a clean project (with and without the optional database drivers) and runs the real CLI. Needs network access.

### Continuous integration

`.github/workflows/ci.yml` runs on every pull request and push to `main`: lint, type-check, build and tests on Ubuntu/macOS/Windows × Node 18/20/22/24, the PostgreSQL + MySQL e2e suites on service containers, and the pack smoke test on Node 18/20/22/24.

## Supported databases & drivers

PostgreSQL, MySQL, and SQLite.

| Engine     | `--dry-run` | Rollback |
| ---------- | ----------- | -------- |
| PostgreSQL | yes         | yes — atomic, verified end-to-end on a real server |
| SQLite     | yes         | yes — atomic, verified end-to-end |
| MySQL      | yes         | **refused** — MySQL has no transactional DDL, so a failure midway could leave the schema half-reverted. The CLI aborts with exit code 2 before changing anything; use `--dry-run` to get the reverse SQL and apply it yourself. |

The database clients are declared as **optional dependencies**, because you only need the one that matches your project's engine:

| Engine     | Client package   | Notes                                                                  |
| ---------- | ---------------- | ---------------------------------------------------------------------- |
| PostgreSQL | `pg`             | Pure JavaScript — no build toolchain required.                         |
| MySQL      | `mysql2`         | Pure JavaScript — no build toolchain required.                         |
| SQLite     | `better-sqlite3` | Native module — needs a C/C++ build toolchain if no prebuilt binary is available for your platform/Node version. |

Because they are optional, a failure to install one (for example, `better-sqlite3` not finding a build toolchain on Windows) does **not** break installation of the CLI. Install only the client for your engine, e.g.:

```bash
npm install pg          # PostgreSQL
npm install mysql2      # MySQL
npm install better-sqlite3   # SQLite (requires a native build toolchain)
```

If you run the CLI against an engine whose client is not installed, it exits with a clear message telling you exactly which package to install — no cryptic native-build stack traces.

## Specification

The full specification — requirements, technical design, and the implementation plan — lives under [`.kiro/specs/prisma-true-rollback-cli/`](.kiro/specs/prisma-true-rollback-cli/).

## Tech stack

TypeScript · Node.js · invoked via `npx` · property-based testing with `fast-check`.

## Publishing to npm

This package is configured to be published to npm. The build is produced from TypeScript into `dist/`, and only `dist/` (plus `package.json`, `README.md`, and `LICENSE`) is included in the published tarball. A `prepare` script builds automatically on install/publish, and `prepublishOnly` runs the type-check and test suite as a safety gate.

Releases are published by GitHub Actions (`.github/workflows/release.yml`) when a version tag is pushed. The workflow re-runs the whole CI first, checks that the tag matches `package.json`, and publishes with npm provenance. Authentication uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/), so no token or repository secret is needed. It has to be configured once in the package settings on npmjs.com (GitHub Actions, workflow `release.yml`, with `npm publish` allowed), and a new configuration expires unless a publish succeeds within 2 days.

| Step                    | Command                                   | Notes                                                            |
| ----------------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| Preview the tarball     | `npm pack --dry-run`                      | Lists exactly what will be published without uploading anything. |
| Rehearse the release    | Actions → Release → Run workflow (`dry_run` = true) | Runs CI and `npm publish --dry-run`; uploads nothing. |
| Bump the version        | `npm version patch\|minor\|major`          | Updates `package.json` and creates the `vX.Y.Z` git tag.         |
| Publish                 | `git push --follow-tags`                  | The tag triggers the release workflow.                           |

Publishing by hand (`npm login` then `npm publish`) also works; `prepublishOnly` runs the type-check and tests either way.

After publishing, anyone can run it without cloning:

```bash
npx prisma-true-rollback-cli <migration-name> --dry-run
```

## Author & motivation

Authored by **Victor Lis Bronzo**. I built this project to explore and test the potential of **Kiro** — the AI-powered development assistant — driving a complete spec-to-implementation workflow: from requirements and technical design through a fully tested, working CLI.

## Configuration notes

- `DATABASE_URL` is read from the process environment, falling back to `prisma/.env` and `.env` (existing environment variables always win).
- Relative SQLite URLs (`file:./dev.db`) are resolved against the `schema.prisma` directory, exactly like Prisma does.
- Reverse SQL is produced with `prisma migrate diff --from-url <db> --to-migrations <migrations without the target>`. The project's local `prisma` install is used when present (otherwise `prisma` from `PATH`). For PostgreSQL/MySQL Prisma requires a shadow database: set `SHADOW_DATABASE_URL`.
