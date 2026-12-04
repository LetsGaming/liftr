/**
 * `node packages/server/dist/backup.js [target.db]` (dev: `pnpm --filter @liftr/server backup`).
 * Safe while the server runs. See docs/operations/docker-deployment.md for restore.
 *
 * Must not import db.ts: that opens the app database and runs migrations on import.
 */
import { createDb } from "@liftr/db";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "./env.js";

export function backupDatabase(sourcePath: string, targetPath: string): void {
  // createDb would create an empty database here and the backup of it would look successful.
  if (!existsSync(sourcePath)) throw new Error(`Source database does not exist: ${sourcePath}`);
  // VACUUM INTO accepts an existing empty file.
  if (existsSync(targetPath)) throw new Error(`Target already exists: ${targetPath}`);
  mkdirSync(path.dirname(targetPath), { recursive: true });

  const sqlite = createDb(sourcePath).$client;
  try {
    sqlite.prepare("VACUUM INTO ?").run(targetPath);
  } catch (err) {
    rmSync(targetPath, { force: true });
    throw err;
  } finally {
    sqlite.close();
  }
}

function defaultTargetPath(): string {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  return path.join(path.dirname(env.dbPath), "backups", `liftr-${stamp}.db`);
}

// argv[1] may be a symlinked or extensionless path; a mismatch would exit 0 without a backup.
const isEntryPoint =
  process.argv[1] !== undefined &&
  createRequire(import.meta.url).resolve(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  try {
    const target = path.resolve(process.argv[2] ?? defaultTargetPath());
    backupDatabase(env.dbPath, target);
    console.log(`Backup written to ${target}`);
  } catch (err) {
    console.error(`Backup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
