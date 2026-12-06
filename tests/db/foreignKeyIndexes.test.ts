import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb, runMigrations, type LiftrDb } from "@liftr/db";

const MIGRATIONS = fileURLToPath(new URL("../../packages/db/drizzle", import.meta.url));

function plan(db: LiftrDb, sql: string, ...params: unknown[]): string {
  const rows = db.$client.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
  return rows.map((r) => r.detail).join("\n");
}

describe("foreign key indexes", () => {
  let db: LiftrDb;

  beforeEach(() => {
    db = createDb(":memory:");
    runMigrations(db);
  });

  afterEach(() => db.$client.close());

  it("looks up prs by set_id with an index (deleting a set nulls prs.set_id)", () => {
    expect(plan(db, "UPDATE prs SET set_id = NULL WHERE set_id = ?", "s1")).toMatch(/USING (COVERING )?INDEX prs_set_idx/);
  });

  it("looks up run_prs by run_id with an index (deleting a run cascades)", () => {
    expect(plan(db, "DELETE FROM run_prs WHERE run_id = ?", "r1")).toMatch(/USING (COVERING )?INDEX run_prs_run_idx/);
  });

  it("looks up a bodyweight log by user and day with an index", () => {
    expect(plan(db, "SELECT * FROM bodyweight_logs WHERE user_id = ? AND date = ?", "u", "2026-01-01")).toMatch(
      /USING INDEX bodyweight_logs_user_date_idx \(user_id=\? AND date=\?\)/,
    );
  });

  it("looks up workout_exercises by exercise_id with an index (exercise usage check and delete)", () => {
    expect(plan(db, "SELECT 1 FROM workout_exercises WHERE exercise_id = ? LIMIT 1", "e1")).toMatch(
      /USING (COVERING )?INDEX workout_exercises_exercise_idx/,
    );
  });
});

describe("upgrading a database that holds duplicate bodyweight rows", () => {
  let dir: string;
  let db: LiftrDb;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "liftr-fkidx-"));
    db = createDb(path.join(dir, "liftr.db"));
  });

  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps every duplicate (user_id, date) row, because the index is not unique", () => {
    const folder = path.join(dir, "migrations");
    cpSync(MIGRATIONS, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { tag: string }[] };
    const before = journal.entries.filter((e) => e.tag < "0008");
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: before }));
    migrate(db, { migrationsFolder: folder });

    db.$client.exec(`
      INSERT INTO bodyweight_logs (id, user_id, date, weight_kg) SELECT 'b1', id, '2026-09-01', 80 FROM users LIMIT 1;
      INSERT INTO bodyweight_logs (id, user_id, date, weight_kg) SELECT 'b2', id, '2026-09-01', 81 FROM users LIMIT 1;
    `);

    runMigrations(db);

    const count = db.$client.prepare("SELECT COUNT(*) FROM bodyweight_logs").pluck().get();
    expect(count).toBe(2);
    const index = db.$client
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'bodyweight_logs_user_date_idx'")
      .pluck()
      .get() as string;
    expect(index).toMatch(/^CREATE INDEX/);
  });
});
