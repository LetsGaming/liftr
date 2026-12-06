import { createDb } from "@liftr/db";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

/** Writes a consistent copy of the database with `VACUUM INTO`. It blocks its thread until the copy
 *  is complete, so a server calls it through `backupInChild.ts`. */
export function copyDatabase(sourcePath: string, targetPath: string): void {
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

/** Opens the copy and checks it. A file that exists is not yet a usable backup. */
export function verifyDatabaseCopy(copyPath: string): void {
  if (!existsSync(copyPath)) throw new Error(`Backup file was not written: ${copyPath}`);
  const copy = createDb(copyPath);
  try {
    const check = copy.$client.pragma("integrity_check", { simple: true });
    if (check !== "ok") throw new Error(`Backup failed its integrity check: ${String(check)}`);
    copy.$client.prepare("SELECT count(*) FROM users").get();
  } finally {
    copy.$client.close();
  }
}
