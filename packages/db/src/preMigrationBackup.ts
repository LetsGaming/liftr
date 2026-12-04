import type { MigrationMeta } from "drizzle-orm/migrator";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import type { LiftrDb } from "./client.js";

type Sqlite = LiftrDb["$client"];

const KEPT_COPIES = 3;
const NAME = String.raw`pre-migration-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z\.db`;
/** Pruning touches only names that match these, so no other file in the folder is ever removed. */
const COPY = new RegExp(`^${NAME}$`);
const UNFINISHED_COPY = new RegExp(String.raw`^${NAME}\.part(-journal)?$`);

/** False for a fresh database, which has nothing to lose. */
function hasPendingMigrations(sqlite: Sqlite, migrations: MigrationMeta[]): boolean {
  const journal = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = '__drizzle_migrations'").get();
  if (!journal) return false;
  const last = sqlite.prepare("SELECT MAX(created_at) FROM __drizzle_migrations").pluck().get();
  // The same rule as drizzle's migrator.
  return last !== null && migrations.some((m) => Number(last) < m.folderMillis);
}

/** Keeps the `keep` matching files whose names sort last, which are the newest. */
function removeMatching(folder: string, pattern: RegExp, keep = 0): void {
  const names = readdirSync(folder).filter((name) => pattern.test(name)).sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) rmSync(path.join(folder, name), { force: true });
}

function warnOnFailure(action: string, work: () => void): void {
  try {
    work();
  } catch (err) {
    console.warn(`WARNING: could not ${action}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Copies a database file that is about to be migrated into `backups` next to it. A copy that fails
 *  must not keep the server from starting, so it only warns. Returns how to remove the new copy, or
 *  nothing when none was saved. */
export function copyBeforeMigrating(sqlite: Sqlite, migrations: MigrationMeta[]): (() => void) | undefined {
  if (sqlite.memory || !hasPendingMigrations(sqlite, migrations)) return undefined;

  const folder = path.join(path.dirname(sqlite.name), "backups");
  const target = path.join(folder, `pre-migration-${new Date().toISOString().replaceAll(":", "-")}.db`);
  const part = `${target}.part`;

  try {
    mkdirSync(folder, { recursive: true });
    removeMatching(folder, UNFINISHED_COPY);
    // Before the new copy, so that a process killed during a migration cannot pile them up.
    warnOnFailure("remove old database copies", () => removeMatching(folder, COPY, KEPT_COPIES - 1));
    // The copy gets its final name only when it is complete.
    sqlite.prepare("VACUUM INTO ?").run(part);
    renameSync(part, target);
  } catch (err) {
    warnOnFailure("remove the unfinished copy", () => rmSync(part, { force: true }));
    console.warn(
      `WARNING: NO COPY OF THE DATABASE WAS SAVED before the migration, which runs anyway. ` +
        `Reason: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
  console.warn(`Saved a copy of the database before the migration: ${target}`);

  return () => warnOnFailure(`remove ${target}`, () => rmSync(target, { force: true }));
}
