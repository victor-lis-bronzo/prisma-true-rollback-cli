// Create / query / drop throwaway databases on a real PostgreSQL or MySQL
// server. The admin URL (TEST_POSTGRES_URL / TEST_MYSQL_URL) is only used to
// run CREATE/DROP DATABASE; each test gets its own main + shadow database.
//
// pg / mysql2 are optional dependencies, so they are imported dynamically.

import { randomBytes } from 'node:crypto';

export type ServerKind = 'postgresql' | 'mysql';

export interface TestDatabases {
  /** URL of the database Prisma migrates and the CLI rolls back. */
  url: string;
  /** URL of the empty shadow database (`SHADOW_DATABASE_URL`). */
  shadowUrl: string;
  /** Run a query against the main database and return its rows. */
  query(sql: string): Promise<Record<string, unknown>[]>;
  /** Run a statement against the main database, ignoring the result. */
  exec(sql: string): Promise<void>;
  /** Names of the user tables in the main database (sorted). */
  tables(): Promise<string[]>;
  /** Names recorded in `_prisma_migrations` (ordered by start time). */
  appliedMigrations(): Promise<string[]>;
  /** Drop both databases. */
  drop(): Promise<void>;
}

function withDatabase(adminUrl: string, name: string): string {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

async function pgClient(url: string) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

async function mysqlConn(url: string) {
  const mysql = await import('mysql2/promise');
  return mysql.createConnection(url);
}

export async function createTestDatabases(
  kind: ServerKind,
  adminUrl: string,
): Promise<TestDatabases> {
  const id = randomBytes(5).toString('hex');
  const main = `ptr_main_${id}`;
  const shadow = `ptr_shadow_${id}`;
  const url = withDatabase(adminUrl, main);
  const shadowUrl = withDatabase(adminUrl, shadow);

  if (kind === 'postgresql') {
    const admin = await pgClient(adminUrl);
    try {
      await admin.query(`CREATE DATABASE ${main}`);
      await admin.query(`CREATE DATABASE ${shadow}`);
    } finally {
      await admin.end();
    }
  } else {
    const admin = await mysqlConn(adminUrl);
    try {
      await admin.query(`CREATE DATABASE ${main}`);
      await admin.query(`CREATE DATABASE ${shadow}`);
    } finally {
      await admin.end();
    }
  }

  const query = async (sql: string): Promise<Record<string, unknown>[]> => {
    if (kind === 'postgresql') {
      const c = await pgClient(url);
      try {
        return (await c.query(sql)).rows as Record<string, unknown>[];
      } finally {
        await c.end();
      }
    }
    const c = await mysqlConn(url);
    try {
      const [rows] = await c.query(sql);
      return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
    } finally {
      await c.end();
    }
  };

  return {
    url,
    shadowUrl,
    query,
    async exec(sql) {
      await query(sql);
    },
    async tables() {
      const sql =
        kind === 'postgresql'
          ? `SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
          : `SELECT table_name AS name FROM information_schema.tables
             WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`;
      const rows = await query(sql);
      return rows
        .map((r) => String(r.name ?? r.TABLE_NAME))
        .filter((n) => n !== '_prisma_migrations')
        .sort();
    },
    async appliedMigrations() {
      const rows = await query(
        'SELECT migration_name FROM _prisma_migrations ORDER BY started_at, migration_name',
      );
      return rows.map((r) => String(r.migration_name));
    },
    async drop() {
      if (kind === 'postgresql') {
        const admin = await pgClient(adminUrl);
        try {
          await admin.query(`DROP DATABASE IF EXISTS ${main} WITH (FORCE)`);
          await admin.query(`DROP DATABASE IF EXISTS ${shadow} WITH (FORCE)`);
        } finally {
          await admin.end();
        }
      } else {
        const admin = await mysqlConn(adminUrl);
        try {
          await admin.query(`DROP DATABASE IF EXISTS ${main}`);
          await admin.query(`DROP DATABASE IF EXISTS ${shadow}`);
        } finally {
          await admin.end();
        }
      }
    },
  };
}
