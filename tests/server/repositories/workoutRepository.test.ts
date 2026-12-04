import { beforeEach, describe, expect, it } from "vitest";
import { exerciseMuscles, muscles, OWNER_USER_ID, prs, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import { createTestDb, insertTestExercise } from "../helpers/testDb.js";
import { findPreviousFinishedWorkout, findPrimaryMuscleSlugsForWorkout, findWorkoutWithExercisesAndSets } from "~server/repositories/workoutRepository.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

describe("findWorkoutWithExercisesAndSets", () => {
  it("joins each set's own pr rows, not every pr for the exercise", async () => {
    const ex = await insertTestExercise(db);
    const [workout] = await db.insert(workouts).values({ userId: OWNER_USER_ID, clientId: "w1", startedAt: new Date(), pausedSeconds: 0 }).returning();
    const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId: ex.id, orderIndex: 0 }).returning();
    const [prSet, plainSet] = await db
      .insert(sets)
      .values([
        { userId: OWNER_USER_ID, workoutExerciseId: we!.id, setIndex: 0, weightKg: 100, reps: 5, kind: "normal", isWarmup: false, loggedAt: new Date(), clientId: "s1" },
        { userId: OWNER_USER_ID, workoutExerciseId: we!.id, setIndex: 1, weightKg: 90, reps: 5, kind: "normal", isWarmup: false, loggedAt: new Date(), clientId: "s2" },
      ])
      .returning();

    await db.insert(prs).values({ userId: OWNER_USER_ID, exerciseId: ex.id, kind: "weight", value: 100, setId: prSet!.id, achievedAt: new Date() });

    const result = await findWorkoutWithExercisesAndSets(db, OWNER_USER_ID, workout!.id);

    const returnedSets = result!.workoutExercises[0]!.sets;
    const returnedPrSet = returnedSets.find((s) => s.id === prSet!.id)!;
    const returnedPlainSet = returnedSets.find((s) => s.id === plainSet!.id)!;
    expect(returnedPrSet.prs).toHaveLength(1);
    expect(returnedPlainSet.prs).toHaveLength(0);
  });

  it("returns an empty prs array for a set with no PR", async () => {
    const ex = await insertTestExercise(db);
    const [workout] = await db.insert(workouts).values({ userId: OWNER_USER_ID, clientId: "w2", startedAt: new Date(), pausedSeconds: 0 }).returning();
    const [we] = await db.insert(workoutExercises).values({ workoutId: workout!.id, exerciseId: ex.id, orderIndex: 0 }).returning();
    await db.insert(sets).values({ userId: OWNER_USER_ID, workoutExerciseId: we!.id, setIndex: 0, weightKg: 50, reps: 8, kind: "normal", isWarmup: false, loggedAt: new Date(), clientId: "s3" });

    const result = await findWorkoutWithExercisesAndSets(db, OWNER_USER_ID, workout!.id);

    expect(result!.workoutExercises[0]!.sets[0]!.prs).toEqual([]);
  });
});

async function insertWorkout(overrides: { clientId: string; startedAt: Date; endedAt?: Date | null }) {
  const [row] = await db
    .insert(workouts)
    .values({ userId: OWNER_USER_ID, clientId: overrides.clientId, startedAt: overrides.startedAt, endedAt: overrides.endedAt ?? null, pausedSeconds: 0 })
    .returning();
  return row!;
}

describe("findPreviousFinishedWorkout", () => {
  const day = (date: string) => new Date(`${date}T11:00:00Z`);
  const finished = (clientId: string, date: string) => insertWorkout({ clientId, startedAt: new Date(`${date}T10:00:00Z`), endedAt: day(date) });

  it("returns the latest workout that ended before the given time, not a later one", async () => {
    await finished("w-oldest", "2026-08-01");
    const previous = await finished("w-previous", "2026-08-02");
    await finished("w-current", "2026-09-04");
    await finished("w-later", "2026-09-05");

    const result = findPreviousFinishedWorkout(db, OWNER_USER_ID, day("2026-09-04"));

    expect(result?.id).toBe(previous.id);
  });

  it("returns null when there is no earlier finished workout (first-ever session)", async () => {
    await finished("w-only", "2026-09-04");

    expect(findPreviousFinishedWorkout(db, OWNER_USER_ID, day("2026-09-04"))).toBeNull();
  });

  it("does not return an unfinished workout even if it's the most recent by startedAt", async () => {
    const earlier = await finished("w-finished", "2026-08-01");
    await insertWorkout({ clientId: "w-unfinished", startedAt: new Date("2026-09-03T10:00:00Z"), endedAt: null });

    expect(findPreviousFinishedWorkout(db, OWNER_USER_ID, day("2026-09-04"))?.id).toBe(earlier.id);
  });
});

describe("findPrimaryMuscleSlugsForWorkout", () => {
  it("returns only primary-role muscles, scoped to the one workout", async () => {
    const chest = (await db.insert(muscles).values({ slug: "chest", svgRegionKey: "mb-chest" }).returning())[0]!;
    const triceps = (await db.insert(muscles).values({ slug: "triceps", svgRegionKey: "ms-tri" }).returning())[0]!;
    const legs = (await db.insert(muscles).values({ slug: "legs", svgRegionKey: "mb-legs" }).returning())[0]!;

    const bench = await insertTestExercise(db, { slug: "bench-press-wr" });
    await db.insert(exerciseMuscles).values([
      { exerciseId: bench.id, muscleId: chest.id, role: "primary" },
      { exerciseId: bench.id, muscleId: triceps.id, role: "secondary" },
    ]);
    const squat = await insertTestExercise(db, { slug: "squat-wr" });
    await db.insert(exerciseMuscles).values([{ exerciseId: squat.id, muscleId: legs.id, role: "primary" }]);

    const workout = await insertWorkout({ clientId: "w-muscles", startedAt: new Date(), endedAt: new Date() });
    const otherWorkout = await insertWorkout({ clientId: "w-other", startedAt: new Date(), endedAt: new Date() });

    const [we] = await db.insert(workoutExercises).values({ workoutId: workout.id, exerciseId: bench.id, orderIndex: 0 }).returning();
    await db.insert(sets).values({ userId: OWNER_USER_ID, workoutExerciseId: we!.id, setIndex: 0, weightKg: 60, reps: 8, kind: "normal", isWarmup: false, loggedAt: new Date(), clientId: "s-wr-1" });

    // Squat set logged in a *different* workout: must not leak into this workout's result.
    const [weOther] = await db.insert(workoutExercises).values({ workoutId: otherWorkout.id, exerciseId: squat.id, orderIndex: 0 }).returning();
    await db.insert(sets).values({ userId: OWNER_USER_ID, workoutExerciseId: weOther!.id, setIndex: 0, weightKg: 100, reps: 5, kind: "normal", isWarmup: false, loggedAt: new Date(), clientId: "s-wr-2" });

    const result = await findPrimaryMuscleSlugsForWorkout(db, workout.id);

    expect(result.map((r) => r.muscleSlug).sort()).toEqual(["chest"]);
  });
});
