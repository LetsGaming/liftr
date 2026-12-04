import { SESSION_ABSOLUTE_TTL_MS, SESSION_IDLE_TTL_MS } from "@liftr/shared";
import Database from "better-sqlite3";
import type { MigrationMeta } from "drizzle-orm/migrator";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { LiftrDb } from "./client.js";

type Sqlite = LiftrDb["$client"];

/** Journal timestamps that releases 1.0.0 to 1.1.3, and 1.2.0, wrote into `__drizzle_migrations`.
 *  1.3.0 replaced those migrations with a new baseline, so the migrator would try to create every
 *  table a second time. Only `sessions` differs between those releases and the new baseline. */
const PRE_1_3_JOURNALS = [
  { applied: [1789561902680], hasExpiresAt: false },
  { applied: [1789561902680, 1789679433542], hasExpiresAt: true },
];

function names(sqlite: Sqlite, query: string): string[] {
  return sqlite.prepare(query).pluck().all() as string[];
}

const tableNames = (sqlite: Sqlite) =>
  names(sqlite, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");

const columnNames = (sqlite: Sqlite, table: string) => names(sqlite, `SELECT name FROM pragma_table_info('${table}')`);

function findPre13Journal(sqlite: Sqlite) {
  if (!tableNames(sqlite).includes("__drizzle_migrations")) return undefined;
  const applied = sqlite.prepare("SELECT created_at FROM __drizzle_migrations ORDER BY created_at").pluck().all();
  const key = applied.map(Number).join();
  return PRE_1_3_JOURNALS.find((journal) => journal.applied.join() === key);
}

function assertReleasedTables(sqlite: Sqlite, baseline: MigrationMeta, hasExpiresAt: boolean): void {
  const added = ["absolute_expires_at", "user_agent", ...(hasExpiresAt ? [] : ["expires_at"])];
  const reference = new Database(":memory:");
  try {
    for (const statement of baseline.sql) reference.exec(statement);
    for (const table of tableNames(reference)) {
      const expected = columnNames(reference, table).filter((c) => table !== "sessions" || !added.includes(c));
      if (columnNames(sqlite, table).sort().join() !== expected.sort().join()) {
        throw new Error(
          `This database is from before 1.3.0, but its table "${table}" does not match that release. Nothing was changed.`,
        );
      }
    }
  } finally {
    reference.close();
  }
}

function backUp(sqlite: Sqlite): string | undefined {
  if (sqlite.memory) return undefined;
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const target = path.join(path.dirname(sqlite.name), "backups", `liftr-before-upgrade-${stamp}.db`);
  // VACUUM INTO accepts an existing empty file, and the cleanup below must not remove one.
  if (existsSync(target)) throw new Error(`Backup target already exists: ${target}`);
  mkdirSync(path.dirname(target), { recursive: true });
  try {
    sqlite.prepare("VACUUM INTO ?").run(target);
  } catch (err) {
    rmSync(target, { force: true });
    throw err;
  }
  return target;
}

/** Takes the statements from the baseline itself, so the result is identical to a fresh database. */
function rebuildSessions(sqlite: Sqlite, baseline: MigrationMeta, hasExpiresAt: boolean): void {
  const createTable = baseline.sql.find((s) => s.trimStart().startsWith("CREATE TABLE `sessions`"));
  if (!createTable) throw new Error("The baseline migration has no sessions table");

  sqlite.exec("ALTER TABLE sessions RENAME TO sessions_pre_1_3");
  sqlite.exec(createTable);
  const kept = "id, user_id, token_hash, created_at, last_used_at";
  const expiresAt = hasExpiresAt ? "expires_at" : `last_used_at + ${SESSION_IDLE_TTL_MS}`;
  // The column default is a fixed date, which would not follow the age of each session.
  sqlite.exec(`
    INSERT INTO sessions (${kept}, expires_at, absolute_expires_at)
    SELECT ${kept}, ${expiresAt}, created_at + ${SESSION_ABSOLUTE_TTL_MS} FROM sessions_pre_1_3
  `);
  sqlite.exec("DROP TABLE sessions_pre_1_3");
  // The old table owned the index names until the drop.
  for (const statement of baseline.sql.filter((s) => s.includes(" ON `sessions` ("))) sqlite.exec(statement);
}

/** Brings a database from a release before 1.3.0 to the current baseline and records the baseline as
 *  applied, so that the migrator continues from there. Does nothing for any other database, and
 *  returns whether it was one from before 1.3.0. The caller must have foreign key enforcement off. */
export function upgradePre13Database(db: LiftrDb, baseline: MigrationMeta): boolean {
  const sqlite = db.$client;
  const found = findPre13Journal(sqlite);
  if (!found) return false;
  assertReleasedTables(sqlite, baseline, found.hasExpiresAt);

  const backupPath = backUp(sqlite);
  console.warn(`Upgrading a database from before 1.3.0.${backupPath ? ` Backup of the old one: ${backupPath}` : ""}`);

  try {
    sqlite
      .transaction(() => {
        // Another process may have upgraded it before this one got the write lock.
        const journal = findPre13Journal(sqlite);
        if (!journal) return;
        rebuildSessions(sqlite, baseline, journal.hasExpiresAt);
        sqlite.exec("DELETE FROM __drizzle_migrations");
        sqlite
          .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
          .run(baseline.hash, baseline.folderMillis);
      })
      .immediate();
  } catch (err) {
    // The rollback left the database as it was. Without this, a restart loop fills the disk.
    if (backupPath) rmSync(backupPath, { force: true });
    throw err;
  }
  return true;
}
