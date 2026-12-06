import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import * as schema from "./schema.js";

/** Under the test runner a database file must live in the OS temporary directory. */
function assertTemporaryUnderTest(filePath: string) {
  if (!process.env.VITEST || filePath === ":memory:") return;
  const rel = relative(resolve(tmpdir()), resolve(filePath));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`createDb under the test runner needs a temporary file, got ${filePath}`);
}

export function createDb(filePath: string) {
  assertTemporaryUnderTest(filePath);
  // better-sqlite3 throws "Cannot open database because the directory does not exist" rather
  // than creating it. data/ is gitignored (local-only, never committed), so a fresh clone or a
  // wiped local data dir must not require a manual `mkdir` before the app can start.
  if (filePath !== ":memory:") mkdirSync(dirname(filePath), { recursive: true });
  const sqlite = new Database(filePath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  return drizzle({ client: sqlite, schema });
}

export type LiftrDb = ReturnType<typeof createDb>;
export { schema };
