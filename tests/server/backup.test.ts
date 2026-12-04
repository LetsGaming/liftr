import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations, type LiftrDb } from "@liftr/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backupDatabase } from "~server/backup.js";

function rowCounts(db: LiftrDb): Record<string, number> {
  const tables = db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
    name: string;
  }[];
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      db.$client.prepare(`SELECT COUNT(*) FROM "${name}"`).pluck().get() as number,
    ]),
  );
}

describe("backupDatabase", () => {
  let dir: string;
  const open: LiftrDb[] = [];
  const openDb = (file: string) => {
    const db = createDb(file);
    open.push(db);
    return db;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "liftr-backup-"));
  });

  afterEach(() => {
    for (const db of open.splice(0)) db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes a database that opens and holds the same row counts", () => {
    const source = openDb(join(dir, "liftr.db"));
    runMigrations(source);
    source.$client.exec("CREATE TABLE probe (id INTEGER); INSERT INTO probe VALUES (1), (2), (3);");
    const target = join(dir, "backups", "copy.db");

    // The source stays open, as with a running server: recent rows are still only in the WAL.
    backupDatabase(join(dir, "liftr.db"), target);

    const copy = openDb(target);
    expect(copy.$client.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(rowCounts(copy)).toEqual(rowCounts(source));
    expect(rowCounts(copy).probe).toBe(3);
  });

  it("refuses to overwrite an existing file", () => {
    openDb(join(dir, "liftr.db")).$client.exec("CREATE TABLE probe (id INTEGER)");
    const target = join(dir, "copy.db");
    writeFileSync(target, "keep me");

    expect(() => backupDatabase(join(dir, "liftr.db"), target)).toThrow(/already exists/);
    expect(readFileSync(target, "utf8")).toBe("keep me");
  });

  it("fails when the source database does not exist", () => {
    const source = join(dir, "missing.db");
    const target = join(dir, "backups", "copy.db");

    expect(() => backupDatabase(source, target)).toThrow(/does not exist/);
    expect(existsSync(source)).toBe(false);
    expect(existsSync(join(dir, "backups"))).toBe(false);
  });
});
