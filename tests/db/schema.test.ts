import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createDb,
  exerciseMuscles,
  exercises,
  inviteCodes,
  muscles,
  OWNER_USER_ID,
  routineExercises,
  routines,
  runMigrations,
  runPrs,
  runRanks,
  runs,
  runStandards,
  sessions,
  sets,
  streaks,
  users,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";

let db: LiftrDb;

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(db);
});

async function insertExercise(overrides: Partial<typeof exercises.$inferInsert> = {}) {
  const [row] = await db
    .insert(exercises)
    .values({
      slug: `exercise-${Math.random().toString(36).slice(2, 8)}`,
      movementPattern: "push",
      ...overrides,
    })
    .returning();
  return row!;
}

async function insertMuscle(slug: string) {
  const [row] = await db.insert(muscles).values({ slug, svgRegionKey: `mb-${slug}` }).returning();
  return row!;
}

describe("row ownership", () => {
  type Column = { name: string; notnull: number; dflt_value: string | null };

  const ownedTables = () =>
    db.$client
      .prepare(
        "SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c ON c.name = 'user_id' WHERE m.type = 'table' ORDER BY m.name",
      )
      .pluck()
      .all() as string[];

  it("covers every table that has an owner column", () => {
    expect(ownedTables()).toEqual([
      "bodyweight_logs",
      "deleted_sets",
      "planned_routes",
      "prs",
      "rank_events",
      "ranks",
      "routines",
      "run_prs",
      "run_rank_events",
      "run_ranks",
      "runs",
      "sessions",
      "sets",
      "settings",
      "streaks",
      "workouts",
    ]);
  });

  it("an insert without a user id throws, on every table that has an owner column", () => {
    const accepted: string[] = [];
    for (const table of ownedTables()) {
      const required = (db.$client.pragma(`table_info(${table})`) as Column[])
        .filter((c) => c.notnull === 1 && c.dflt_value === null && c.name !== "user_id")
        .map((c) => c.name);
      const insert = () =>
        db.$client
          .prepare(`INSERT INTO ${table} (${required.join()}) VALUES (${required.map(() => "1").join()})`)
          .run();
      try {
        insert();
        accepted.push(table);
      } catch (err) {
        const { message } = err as Error;
        if (message !== `NOT NULL constraint failed: ${table}.user_id`) accepted.push(`${table}: ${message}`);
      }
    }
    expect(accepted).toEqual([]);
  });

  it("rejects an ORM insert whose user id is undefined", async () => {
    await expect(db.insert(routines).values({ userId: undefined as unknown as string, name: "Nobody's" })).rejects.toThrow(
      /NOT NULL constraint failed: routines.user_id/,
    );
  });

  it("rejects an empty user id", async () => {
    await expect(db.insert(routines).values({ userId: "", name: "Nobody's" })).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("uniqueness constraints", () => {
  it("rejects a second exercise with the same slug", async () => {
    await insertExercise({ slug: "bench-press" });

    await expect(insertExercise({ slug: "bench-press" })).rejects.toThrow();
  });

  it("rejects a second streak row for the same date + kind (streaks_date_kind_idx)", async () => {
    await db.insert(streaks).values({ userId: OWNER_USER_ID, date: "2026-09-07", kind: "workout" });

    await expect(db.insert(streaks).values({ userId: OWNER_USER_ID, date: "2026-09-07", kind: "workout" })).rejects.toThrow();
  });

  it("allows the same date with a different kind (the unique index is on the pair, not the date alone)", async () => {
    await db.insert(streaks).values({ userId: OWNER_USER_ID, date: "2026-09-07", kind: "workout" });

    await expect(db.insert(streaks).values({ userId: OWNER_USER_ID, date: "2026-09-07", kind: "run" })).resolves.not.toThrow();
  });

  it("enforces a unique username", async () => {
    await db.insert(users).values({ username: "alice", name: "Alice", role: "member" });
    await expect(
      db.insert(users).values({ username: "alice", name: "Alice Two", role: "member" }),
    ).rejects.toThrow();
  });
});

describe("NOT NULL constraints", () => {
  it("rejects an exercise insert missing the required movementPattern column", async () => {
    await expect(
      db.insert(exercises).values({ slug: "no-pattern", movementPattern: undefined as unknown as string }),
    ).rejects.toThrow();
  });
});

describe("foreign key cascade behavior", () => {
  it("cascades exercise_muscles rows when the exercise they tag is deleted", async () => {
    const exercise = await insertExercise();
    const muscle = await insertMuscle("chest");
    await db.insert(exerciseMuscles).values({ exerciseId: exercise.id, muscleId: muscle.id, role: "primary" });

    await db.delete(exercises).where(eq(exercises.id, exercise.id));

    const remaining = await db.query.exerciseMuscles.findMany({
      where: (em, { eq }) => eq(em.exerciseId, exercise.id),
    });
    expect(remaining).toHaveLength(0);
  });

  it("cascades sets when their workout_exercise is deleted", async () => {
    const exercise = await insertExercise();
    const [workout] = await db.insert(workouts).values({ userId: OWNER_USER_ID, startedAt: new Date(), clientId: "wk-1" }).returning();
    const [workoutExercise] = await db
      .insert(workoutExercises)
      .values({ workoutId: workout!.id, exerciseId: exercise.id })
      .returning();
    await db.insert(sets).values({
      userId: OWNER_USER_ID,
      workoutExerciseId: workoutExercise!.id,
      setIndex: 0,
      reps: 5,
      loggedAt: new Date(),
      clientId: "set-1",
    });

    await db.delete(workoutExercises).where(eq(workoutExercises.id, workoutExercise!.id));

    const remaining = await db.query.sets.findMany({
      where: (s, { eq: whereEq }) => whereEq(s.workoutExerciseId, workoutExercise!.id),
    });
    expect(remaining).toHaveLength(0);
  });

  it("sets workouts.routineId to null (not a delete) when the referenced routine is removed", async () => {
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Push Day" }).returning();
    const [workout] = await db
      .insert(workouts)
      .values({ userId: OWNER_USER_ID, routineId: routine!.id, startedAt: new Date(), clientId: "wk-set-null" })
      .returning();

    await db.delete(routines).where(eq(routines.id, routine!.id));

    const stillThere = await db.query.workouts.findFirst({ where: (w, { eq: whereEq }) => whereEq(w.id, workout!.id) });
    expect(stillThere).toBeDefined();
    expect(stillThere?.routineId).toBeNull();
  });

  it("restricts deleting an exercise that's still referenced by a routine_exercises row", async () => {
    const exercise = await insertExercise();
    const [routine] = await db.insert(routines).values({ userId: OWNER_USER_ID, name: "Pull Day" }).returning();
    await db.insert(routineExercises).values({ routineId: routine!.id, exerciseId: exercise.id });

    await expect(db.delete(exercises).where(eq(exercises.id, exercise.id))).rejects.toThrow();
  });

  it("cascades session deletion when the owning user is deleted", async () => {
    const [user] = await db.insert(users).values({ username: "bob", name: "Bob", role: "member" }).returning();
    await db.insert(sessions).values({ userId: user!.id, tokenHash: "abc", expiresAt: new Date(Date.now() + 1000) });
    await db.delete(users).where(eq(users.id, user!.id));
    const remaining = await db.query.sessions.findMany({ where: eq(sessions.userId, user!.id) });
    expect(remaining).toEqual([]);
  });

  it("sets usedByUserId to null (not deleting the invite row) when the redeeming user is deleted", async () => {
    const [member] = await db.insert(users).values({ username: "carol", name: "Carol", role: "member" }).returning();
    const [invite] = await db
      .insert(inviteCodes)
      .values({ code: "ABCD2345", createdByUserId: OWNER_USER_ID, expiresAt: new Date(Date.now() + 86_400_000), usedByUserId: member!.id })
      .returning();
    await db.delete(users).where(eq(users.id, member!.id));
    const row = await db.query.inviteCodes.findFirst({ where: eq(inviteCodes.id, invite!.id) });
    expect(row?.usedByUserId).toBeNull();
  });
});

describe("running rank engine tables", () => {
  it("rejects a second run_standards row for the same (category, sex, tier, division)", async () => {
    await db.insert(runStandards).values({
      category: "5k",
      sex: "male",
      tier: "initiate",
      division: 5,
      threshold: 2.5,
      trust: "real",
    });

    await expect(
      db.insert(runStandards).values({
        category: "5k",
        sex: "male",
        tier: "initiate",
        division: 5,
        threshold: 2.6,
        trust: "real",
      }),
    ).rejects.toThrow();
  });

  it("rejects a second run_ranks row for the same (userId, category) composite primary key", async () => {
    await db.insert(runRanks).values({ userId: OWNER_USER_ID, category: "10k", tier: "trainee", division: 3, lp: 50, computedAt: new Date() });

    await expect(
      db.insert(runRanks).values({ userId: OWNER_USER_ID, category: "10k", tier: "trainee", division: 2, lp: 60, computedAt: new Date() }),
    ).rejects.toThrow();
  });

  it("allows a run_prs row referencing a real run, and does not reject a second row for the same (userId, category, kind)", async () => {
    const [run] = await db
      .insert(runs)
      .values({ userId: OWNER_USER_ID, source: "manual", startedAt: new Date(), distanceM: 5000, durationS: 1500, clientId: "run-1" })
      .returning();

    await db.insert(runPrs).values({ userId: OWNER_USER_ID, category: "5k", kind: "time", value: 1500, runId: run!.id, achievedAt: new Date() });

    // "best" is an application-level concept (findBestRunPrByKind, Task 9): the DB allows
    // multiple historical rows per (userId, category, kind), same as the existing `prs` table.
    await expect(
      db.insert(runPrs).values({ userId: OWNER_USER_ID, category: "5k", kind: "time", value: 1400, runId: run!.id, achievedAt: new Date() }),
    ).resolves.not.toThrow();
  });

  it("cascades run_prs rows when the run they reference is deleted", async () => {
    const [run] = await db
      .insert(runs)
      .values({ userId: OWNER_USER_ID, source: "manual", startedAt: new Date(), distanceM: 5000, durationS: 1500, clientId: "run-2" })
      .returning();
    await db.insert(runPrs).values({ userId: OWNER_USER_ID, category: "5k", kind: "time", value: 1500, runId: run!.id, achievedAt: new Date() });

    await db.delete(runs).where(eq(runs.id, run!.id));

    const remaining = await db.query.runPrs.findMany({ where: (rp, { eq: whereEq }) => whereEq(rp.runId, run!.id) });
    expect(remaining).toHaveLength(0);
  });
});
