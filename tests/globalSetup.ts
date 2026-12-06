import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { createDb, runMigrations } from "@liftr/db";

/** Creates and migrates the run's temporary database (see vitest.config.ts) before any worker starts.
 *  Workers that import the server app would otherwise migrate the same empty file at once, and
 *  drizzle's migrator does not retry a lock. The folder is removed afterwards. */
export default function setup() {
  const folder = process.env.LIFTR_VITEST_DB_DIR ?? "";
  if (!path.basename(folder).startsWith("liftr-vitest-")) throw new Error("tests/globalSetup.ts: no temporary database folder");
  mkdirSync(folder, { recursive: true });
  const db = createDb(path.join(folder, "liftr.db"));
  runMigrations(db);
  db.$client.close();
  return () => rmSync(folder, { recursive: true, force: true });
}
