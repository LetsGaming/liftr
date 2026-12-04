import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDb,
  exercises,
  muscles,
  OWNER_USER_ID,
  ranks,
  runMigrations,
  settings,
  sets,
  users,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";

let db: LiftrDb;

beforeEach(() => {
  db = createDb(":memory:");
});

function tableNames(database: LiftrDb): string[] {
  const rows = database.$client
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

describe("runMigrations", () => {
  it("creates the schema's tables on a fresh db, spot-checked across catalog/log/rank areas", () => {
    runMigrations(db);

    const names = tableNames(db);
    for (const expected of ["exercises", "muscles", "workouts", "sets", "ranks", "streaks", "settings"]) {
      expect(names).toContain(expected);
    }
  });

  it("produces a db that can actually be written to and read from, not just table shells", async () => {
    runMigrations(db);

    const [muscle] = await db.insert(muscles).values({ slug: "chest", svgRegionKey: "mb-chest" }).returning();
    expect(muscle?.slug).toBe("chest");

    const found = await db.query.muscles.findFirst({ where: (m, { eq }) => eq(m.slug, "chest") });
    expect(found?.id).toBe(muscle?.id);
  });

  it("is idempotent: calling it again on an already-migrated db does not error or duplicate applied migrations", async () => {
    runMigrations(db);
    const namesAfterFirstRun = tableNames(db);
    const migrationRowsAfterFirstRun = db.$client
      .prepare("SELECT COUNT(*) as count FROM __drizzle_migrations")
      .get() as { count: number };

    // Insert a row between the two runs so we can also confirm re-running migrations doesn't
    // touch (e.g. wipe or recreate) tables that already exist and already hold data.
    const [exercise] = await db
      .insert(exercises)
      .values({ slug: "bench-press", movementPattern: "push" })
      .returning();

    expect(() => runMigrations(db)).not.toThrow();

    const namesAfterSecondRun = tableNames(db);
    const migrationRowsAfterSecondRun = db.$client
      .prepare("SELECT COUNT(*) as count FROM __drizzle_migrations")
      .get() as { count: number };

    expect(namesAfterSecondRun).toEqual(namesAfterFirstRun);
    expect(migrationRowsAfterSecondRun.count).toBe(migrationRowsAfterFirstRun.count);

    const stillThere = await db.query.exercises.findFirst({ where: (e, { eq }) => eq(e.id, exercise!.id) });
    expect(stillThere?.slug).toBe("bench-press");
  });

  it("leaves foreign key enforcement on across the migration run, so schema-declared cascades/restricts hold immediately after", async () => {
    runMigrations(db);
    expect(db.$client.pragma("foreign_keys", { simple: true })).toBe(1);

    const [exercise] = await db
      .insert(exercises)
      .values({ slug: "row-machine", movementPattern: "pull" })
      .returning();
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, startedAt: new Date(), clientId: "client-1" })
      .returning();
    const [workoutExercise] = await db
      .insert(workoutExercises)
      .values({ workoutId: workout!.id, exerciseId: exercise!.id })
      .returning();

    await expect(
      db.insert(sets).values({
        userId: OWNER_USER_ID,
        workoutExerciseId: "not-a-real-id",
        setIndex: 0,
        reps: 5,
        loggedAt: new Date(),
        clientId: "client-set-1",
      }),
    ).rejects.toThrow();

    // Sanity: the real workoutExerciseId works, confirming the rejection above was the FK check
    // (not some unrelated column error).
    await expect(
      db.insert(sets).values({
        userId: OWNER_USER_ID,
        workoutExerciseId: workoutExercise!.id,
        setIndex: 0,
        reps: 5,
        loggedAt: new Date(),
        clientId: "client-set-2",
      }),
    ).resolves.not.toThrow();
  });

  it("seeds exactly one owner user and leaves the fk graph consistent (multi-user hardening)", async () => {
    runMigrations(db);

    const violations = db.$client.pragma("foreign_key_check") as unknown[];
    expect(violations).toEqual([]);

    const allUsers = await db.query.users.findMany();
    expect(allUsers).toHaveLength(1);
    expect(allUsers[0]).toMatchObject({ id: OWNER_USER_ID, role: "owner", username: "owner", passwordHash: null });
  });

  it("enforces per-user composite primary keys (multi-user hardening)", async () => {
    runMigrations(db);

    const [exercise] = await db
      .insert(exercises)
      .values({ slug: "front-squat", movementPattern: "squat" })
      .returning();

    await db
      .insert(ranks)
      .values({
        userId: OWNER_USER_ID,
        exerciseId: exercise!.id,
        tier: "initiate",
        division: 1,
        lp: 0,
        e1rm: 0,
        trust: "synthetic",
        computedAt: new Date(),
      });

    // Composite PK (userId, exerciseId) must reject a duplicate for the same owner user.
    await expect(
      db.insert(ranks).values({
        userId: OWNER_USER_ID,
        exerciseId: exercise!.id,
        tier: "initiate",
        division: 1,
        lp: 0,
        e1rm: 0,
        trust: "synthetic",
        computedAt: new Date(),
      }),
    ).rejects.toThrow();

    await db.insert(settings).values({ userId: OWNER_USER_ID, key: "units", value: "metric" });

    await expect(db.insert(settings).values({ userId: OWNER_USER_ID, key: "units", value: "imperial" })).rejects.toThrow();
  });

  it("cascades a deleted user onto their own rows without touching the shared exercise catalog (multi-user hardening)", async () => {
    runMigrations(db);

    const [otherUser] = await db.insert(users).values({ username: "member", name: "Member", role: "member" }).returning();
    const [exercise] = await db
      .insert(exercises)
      .values({ slug: "incline-press", movementPattern: "push" })
      .returning();
    await db.insert(workouts).values({ startedAt: new Date(), clientId: "member-client-1", userId: otherUser!.id });

    await db.delete(users).where(eq(users.id, otherUser!.id));

    const remainingWorkouts = await db.query.workouts.findMany({
      where: (w, { eq: eqOp }) => eqOp(w.userId, otherUser!.id),
    });
    expect(remainingWorkouts).toHaveLength(0);

    const stillCataloged = await db.query.exercises.findFirst({ where: (e, { eq: eqOp }) => eqOp(e.id, exercise!.id) });
    expect(stillCataloged).toBeDefined();
  });
});

const FIXTURES = fileURLToPath(new URL("./fixtures", import.meta.url));
const MIGRATIONS = fileURLToPath(new URL("../../packages/db/drizzle", import.meta.url));

type Release = { line: "pre-1.3" | "current"; migrations: number };
type Journal = { entries: { tag: string; when: number }[] };

const DAY_MS = 24 * 60 * 60 * 1000;

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const releases = readJson<Record<string, Release>>(path.join(FIXTURES, "releases.json"));

describe("upgrading a released database", () => {
  let dir: string;
  let opened: LiftrDb[];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "liftr-upgrade-"));
    opened = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    for (const database of opened) database.$client.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function open(name: string): LiftrDb {
    const database = createDb(path.join(dir, name));
    opened.push(database);
    return database;
  }

  function releasedDb(release: Release, name = "liftr.db"): LiftrDb {
    const folder = path.join(dir, `migrations-${name}`);
    cpSync(release.line === "pre-1.3" ? path.join(FIXTURES, "pre-1.3") : MIGRATIONS, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const journal = readJson<Journal>(journalPath);
    writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, release.migrations) }));
    const database = open(name);
    migrate(database, { migrationsFolder: folder });
    return database;
  }

  function columns(database: LiftrDb, table: string): string[] {
    return (database.$client.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
  }

  function insertRows(database: LiftrDb) {
    const sqlite = database.$client;
    sqlite.exec(`
      INSERT INTO users (id, username, name, role, created_at) VALUES ('u2', 'member', 'Member', 'member', 1000);
      INSERT INTO exercises (id, slug, movement_pattern) VALUES ('e1', 'bench-press', 'push');
      INSERT INTO workouts (id, user_id, started_at, client_id) VALUES ('w1', 'u2', 2000, 'c1');
      INSERT INTO workout_exercises (id, workout_id, exercise_id) VALUES ('we1', 'w1', 'e1');
      INSERT INTO sets (id, user_id, workout_exercise_id, set_index, weight_kg, reps, logged_at, client_id)
        VALUES ('s1', 'u2', 'we1', 0, 80, 5, 3000, 'c2');
      INSERT INTO bodyweight_logs (id, user_id, date, weight_kg) VALUES ('b1', 'u2', '2026-09-01', 81.5);
      INSERT INTO settings (user_id, key, value) VALUES ('u2', 'units', 'metric');
      INSERT INTO runs (id, user_id, source, started_at, distance_m, duration_s, client_id)
        VALUES ('r1', 'u2', 'manual', 4000, 5000, 1500, 'c3');
      INSERT INTO run_points (run_id, idx, t, lat, lon) VALUES ('r1', 0, 0, 52.5, 13.4);
      INSERT INTO routines (id, user_id, name) VALUES ('ro1', 'u2', 'Push');
      INSERT INTO routine_exercises (id, routine_id, exercise_id) VALUES ('rx1', 'ro1', 'e1');
      INSERT INTO mesocycles (id, routine_id, total_weeks, week_percents) VALUES ('m1', 'ro1', 4, '[]');
      UPDATE workouts SET routine_id = 'ro1' WHERE id = 'w1';
      INSERT INTO planned_routes (id, user_id, name, waypoints_json, distance_m, geometry_source, computed_at)
        VALUES ('pr1', 'u2', 'Loop', '[]', 5000, 'straight', 4000);
      INSERT INTO planned_route_points (route_id, idx, lat, lon) VALUES ('pr1', 0, 52.5, 13.4);
      UPDATE runs SET planned_route_id = 'pr1' WHERE id = 'r1';
      INSERT INTO ranks (user_id, exercise_id, tier, division, lp, e1rm, trust, computed_at)
        VALUES ('u2', 'e1', 'trainee', 2, 10, 93, 'real', 3000);
      INSERT INTO prs (id, user_id, exercise_id, kind, value, set_id, achieved_at)
        VALUES ('p1', 'u2', 'e1', 'weight', 80, 's1', 3000);
      INSERT INTO rank_events (id, user_id, exercise_id, tier, division, occurred_at)
        VALUES ('re1', 'u2', 'e1', 'trainee', 2, 3000);
      INSERT INTO run_ranks (user_id, category, tier, division, lp, computed_at) VALUES ('u2', '5k', 'trainee', 2, 10, 4000);
      INSERT INTO run_rank_events (id, user_id, category, tier, division, occurred_at)
        VALUES ('rre1', 'u2', '5k', 'trainee', 2, 4000);
      INSERT INTO run_prs (id, user_id, category, kind, value, run_id, achieved_at)
        VALUES ('rp1', 'u2', '5k', 'time', 1500, 'r1', 4000);
      INSERT INTO streaks (user_id, date, kind) VALUES ('u2', '2026-09-01', 'run');
    `);
    const expires = columns(database, "sessions").includes("expires_at");
    sqlite.exec(`
      INSERT INTO sessions (id, user_id, token_hash, created_at, last_used_at${expires ? ", expires_at" : ""})
        VALUES ('se1', 'u2', 'hash', 5000, 6000${expires ? ", 7000" : ""});
    `);
  }

  function tableNames(database: LiftrDb): string[] {
    return database.$client
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all() as string[];
  }

  function rows(database: LiftrDb): Record<string, unknown[]> {
    return Object.fromEntries(
      tableNames(database)
        .filter((t) => t !== "__drizzle_migrations")
        .map((t) => [t, database.$client.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]),
    );
  }

  function schemaOf(database: LiftrDb) {
    const objects = database.$client
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
      .all() as { sql: string | null }[];
    return {
      objects: objects.map((o) => ({ ...o, sql: o.sql?.replaceAll("\r\n", "\n") })),
      applied: database.$client.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at").all(),
    };
  }

  function expectRowsKept(database: LiftrDb, before: Record<string, unknown[]>) {
    const after = rows(database);
    for (const [table, oldRows] of Object.entries(before)) {
      expect(after[table], table).toHaveLength(oldRows.length);
      oldRows.forEach((row, i) => expect(after[table]![i], table).toMatchObject(row as object));
    }
  }

  const backups = () => (existsSync(path.join(dir, "backups")) ? readdirSync(path.join(dir, "backups")) : []);

  it.each(Object.entries(releases))("upgrades a database from each released tag: %s", (_tag, release) => {
    const database = releasedDb(release);
    insertRows(database);
    const before = rows(database);

    runMigrations(database);

    const fresh = open("fresh.db");
    runMigrations(fresh);
    expect(schemaOf(database)).toEqual(schemaOf(fresh));
    expectRowsKept(database, before);
    expect(database.$client.pragma("foreign_key_check")).toEqual([]);
    expect(database.$client.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(backups()).toHaveLength(release.line === "pre-1.3" ? 1 : 0);
  });

  it.each([
    { migrations: 1, expiresAt: 6000 + 30 * DAY_MS },
    { migrations: 2, expiresAt: 7000 },
  ])("sets the expiry of carried-over sessions after $migrations old migration(s)", ({ migrations, expiresAt }) => {
    const database = releasedDb({ line: "pre-1.3", migrations });
    insertRows(database);

    runMigrations(database);

    expect(database.$client.prepare("SELECT expires_at, absolute_expires_at, user_agent FROM sessions").get()).toEqual({
      expires_at: expiresAt,
      absolute_expires_at: 5000 + 90 * DAY_MS,
      user_agent: null,
    });
  });

  it("backs up the old database before it changes it, only once", () => {
    const database = releasedDb({ line: "pre-1.3", migrations: 2 });
    insertRows(database);
    const before = rows(database);

    runMigrations(database);
    runMigrations(database);

    expect(backups()).toHaveLength(1);
    const backup = open(path.join("backups", backups()[0]!));
    expect(rows(backup)).toEqual(before);
    expect(columns(backup, "sessions")).not.toContain("absolute_expires_at");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(backups()[0]!));
  });

  it("writes no backup for a fresh database", () => {
    const database = open("liftr.db");

    runMigrations(database);
    runMigrations(database);

    expect(backups()).toEqual([]);
  });

  it("does not change an old database whose tables do not match the release", () => {
    const database = releasedDb({ line: "pre-1.3", migrations: 2 });
    database.$client.exec("ALTER TABLE users ADD nickname text");
    const before = database.$client.prepare("SELECT sql FROM sqlite_master ORDER BY name").all();

    expect(() => runMigrations(database)).toThrow(/does not match/);

    expect(database.$client.prepare("SELECT sql FROM sqlite_master ORDER BY name").all()).toEqual(before);
    expect(backups()).toEqual([]);
  });

  it("rolls the old database back and removes the backup when the upgrade fails", () => {
    const database = releasedDb({ line: "pre-1.3", migrations: 2 });
    insertRows(database);
    // Fails on the journal rewrite, after the sessions table has already been rebuilt.
    database.$client.exec(`
      CREATE TRIGGER fail_late BEFORE DELETE ON __drizzle_migrations
      BEGIN SELECT RAISE(ABORT, 'late failure'); END
    `);
    const schema = () => database.$client.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    const sessionRows = () => database.$client.prepare("SELECT * FROM sessions").all();
    const before = { schema: schema(), rows: rows(database), sessions: sessionRows() };

    expect(() => runMigrations(database)).toThrow(/late failure/);

    expect(sessionRows()).toEqual(before.sessions);
    expect(tableNames(database)).not.toContain("sessions_pre_1_3");
    expect(rows(database)).toEqual(before.rows);
    expect(schema()).toEqual(before.schema);
    expect(database.$client.prepare("SELECT COUNT(*) FROM __drizzle_migrations").pluck().get()).toBe(2);
    expect(database.$client.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(backups()).toEqual([]);
  });
});

describe("released migrations", () => {
  it("fails when a released migration file changes", () => {
    const released = readJson<{ tag: string; when: number; sha256: string }[]>(
      path.join(FIXTURES, "released-migrations.json"),
    );
    const { entries } = readJson<Journal>(path.join(MIGRATIONS, "meta/_journal.json"));

    const current = entries.map(({ tag, when }) => {
      const file = path.join(MIGRATIONS, `${tag}.sql`);
      const sql = existsSync(file) ? readFileSync(file, "utf8").replaceAll("\r\n", "\n") : "";
      return { tag, when, sha256: createHash("sha256").update(sql).digest("hex") };
    });

    // The list holds released migrations only: add an entry when a release ships it. Never edit or
    // remove one, because installed databases already ran that file.
    expect(current.slice(0, released.length)).toEqual(released);
    // The migrator skips a migration that is not newer than the last one it applied.
    const times = current.map((m) => m.when);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });
});
