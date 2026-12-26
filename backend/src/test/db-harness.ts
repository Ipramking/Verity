import "./env-setup.js";
import { promises as fs, mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import { FileMigrationProvider, Migrator } from "kysely/migration";
import { createDb } from "@verity/db";
// Imported by path so that the embedded Postgres package is never loaded by
// anything that only uses @verity/db.
import { startLocalPostgres } from "@verity/db/src/local-postgres.js";
import { db, setDb } from "../db.js";

const migrationFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");

/** The suites that need a real Postgres run only when asked to. */
export const dbTests = {
  skip: process.env.VERITY_DB_TESTS === "1" ? false : "VERITY_DB_TESTS=1 not set",
} as const;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

let stop: (() => Promise<void>) | null = null;

/** Moves the throw-away database between migrations, for tests of one. */
export function testMigrator(): Migrator {
  return new Migrator({ db, provider: new FileMigrationProvider({ fs, path, migrationFolder }) });
}

/** Starts a throw-away Postgres, migrates it to latest and points `db` at it. */
export async function setupTestDb(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), "verity-db-test-"));
  const pg = await startLocalPostgres({ port: await freePort(), dataDir });
  setDb(createDb(pg.connectionString));
  stop = async () => {
    await db.destroy();
    await pg.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };

  const { error } = await testMigrator().migrateToLatest();
  if (error) throw error;
}

export async function teardownTestDb(): Promise<void> {
  await stop?.();
  stop = null;
}

/** Every table the migrations created, except Kysely's own bookkeeping. */
async function tableNames(): Promise<string[]> {
  const { rows } = await sql<{ tablename: string }>`
    select tablename from pg_tables where schemaname = 'public' and tablename not like 'kysely%'
    order by tablename
  `.execute(db);
  return rows.map((r) => r.tablename);
}

export async function reset(): Promise<void> {
  // Only ever the throw-away database: setupTestDb() has to have run.
  if (!stop) throw new Error("setupTestDb() has not run");
  const tables = (await tableNames()).map((t) => sql.table(t));
  await sql`truncate table ${sql.join(tables)} restart identity cascade`.execute(db);
}

/** All rows of all tables, for "running this again changed nothing" checks.
 * `updated_at` is left out: handlers touch it on every pass. */
export async function snapshot(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of await tableNames()) {
    const { rows } = await sql<{ row: Record<string, unknown> }>`
      select to_jsonb(t) - 'updated_at' as row from ${sql.table(table)} t order by 1
    `.execute(db);
    out[table] = rows.map((r) => r.row);
  }
  return out;
}
