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

export interface PreMigrationCopy {
  /** Removes this copy. For a migration that rolled back, which leaves the database as it was. */
  discard(): void;
  /** Removes all but the newest copies. */
  prune(): void;
}

/** False for a fresh database, which has nothing to lose. */
function hasPendingMigrations(sqlite: Sqlite, migrations: MigrationMeta[]): boolean {
  const journal = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = '__drizzle_migrations'").get();
  if (!journal) return false;
  const last = sqlite.prepare("SELECT MAX(created_at) FROM __drizzle_migrations").pluck().get();
  // The same rule as drizzle's migrator.
  return last !== null && migrations.some((m) => Number(last) < m.folderMillis);
}

function removeMatching(folder: string, pattern: RegExp, keep: (names: string[]) => string[] = () => []): void {
  const names = readdirSync(folder).filter((name) => pattern.test(name)).sort();
  const kept = new Set(keep(names));
  for (const name of names) if (!kept.has(name)) rmSync(path.join(folder, name), { force: true });
}

function warnOnFailure(action: string, work: () => void): void {
  try {
    work();
  } catch (err) {
    console.warn(`WARNING: could not ${action}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Copies a database file that is about to be migrated into `backups` next to it. A copy that fails
 *  must not keep the server from starting, so it only warns. */
export function copyBeforeMigrating(sqlite: Sqlite, migrations: MigrationMeta[]): PreMigrationCopy | undefined {
  if (sqlite.memory || !hasPendingMigrations(sqlite, migrations)) return undefined;

  const folder = path.join(path.dirname(sqlite.name), "backups");
  const name = `pre-migration-${new Date().toISOString().replaceAll(":", "-")}.db`;
  const target = path.join(folder, name);
  const part = `${target}.part`;

  try {
    mkdirSync(folder, { recursive: true });
    removeMatching(folder, UNFINISHED_COPY);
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

  return {
    discard: () => warnOnFailure(`remove ${target}`, () => rmSync(target, { force: true })),
    // The new copy is kept by name, so a clock that went backwards cannot prune it.
    prune: () =>
      warnOnFailure("remove old database copies", () =>
        removeMatching(folder, COPY, (names) => [name, ...names.filter((n) => n !== name).slice(1 - KEPT_COPIES)]),
      ),
  };
}
