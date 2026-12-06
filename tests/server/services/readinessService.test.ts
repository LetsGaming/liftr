import { beforeEach, describe, expect, it } from "vitest";
import { desc, eq } from "drizzle-orm";
import {
  exerciseMuscles,
  exercises,
  muscles,
  OWNER_USER_ID,
  sets,
  workoutExercises,
  workouts,
  type LiftrDb,
} from "@liftr/db";
import { computeMuscleLastTrained } from "~server/services/readinessService.js";
import { buildHistoryFixture } from "../helpers/historyFixture.js";
import { createTestDb, insertTestExercise, insertTestUser } from "../helpers/testDb.js";

let db: LiftrDb;

beforeEach(() => {
  db = createTestDb();
});

async function insertMuscle(slug: string) {
  const [row] = await db.insert(muscles).values({ slug, svgRegionKey: `mb-${slug}` }).returning();
  return row!;
}

async function linkExerciseMuscle(exerciseId: string, muscleId: string, role: "primary" | "secondary") {
  await db.insert(exerciseMuscles).values({ exerciseId, muscleId, role });
}

async function logSet(exerciseId: string, loggedAt: Date) {
  const [workout] = await db
    .insert(workouts)
    .values({ userId: OWNER_USER_ID, clientId: `w-${Math.random()}`, startedAt: loggedAt, pausedSeconds: 0 })
    .returning();
  const [we] = await db
    .insert(workoutExercises)
    .values({ workoutId: workout!.id, exerciseId, orderIndex: 0 })
    .returning();
  await db.insert(sets).values({
    userId: OWNER_USER_ID,
    workoutExerciseId: we!.id,
    setIndex: 0,
    weightKg: 50,
    reps: 5,
    kind: "normal",
    isWarmup: false,
    loggedAt,
    clientId: `s-${Math.random()}`,
  });
}

describe("computeMuscleLastTrained", () => {
  it("returns an empty array when no muscles are modeled", async () => {
    expect(await computeMuscleLastTrained(db, OWNER_USER_ID)).toEqual([]);
  });

  it("reports lastTrainedAt null and wasPrimary true for a muscle never trained", async () => {
    await insertMuscle("chest");

    const result = await computeMuscleLastTrained(db, OWNER_USER_ID);

    expect(result).toEqual([{ slug: "chest", lastTrainedAt: null, wasPrimary: true }]);
  });

  it("reports the most recent set's timestamp and role for a trained muscle", async () => {
    const muscle = await insertMuscle("chest");
    const exercise = await insertTestExercise(db);
    await linkExerciseMuscle(exercise.id, muscle.id, "primary");
    const loggedAt = new Date("2026-09-01T10:00:00Z");
    await logSet(exercise.id, loggedAt);

    const result = await computeMuscleLastTrained(db, OWNER_USER_ID);

    expect(result).toEqual([{ slug: "chest", lastTrainedAt: loggedAt.toISOString(), wasPrimary: true }]);
  });

  it("picks whichever involvement happened most recently, primary or secondary", async () => {
    const muscle = await insertMuscle("triceps");
    const primaryExercise = await insertTestExercise(db);
    const secondaryExercise = await insertTestExercise(db);
    await linkExerciseMuscle(primaryExercise.id, muscle.id, "primary");
    await linkExerciseMuscle(secondaryExercise.id, muscle.id, "secondary");

    // primary involvement happened earlier...
    await logSet(primaryExercise.id, new Date("2026-09-01T10:00:00Z"));
    // ...but a secondary involvement happened more recently, so it wins for "last trained."
    const laterLoggedAt = new Date("2026-09-03T10:00:00Z");
    await logSet(secondaryExercise.id, laterLoggedAt);

    const result = await computeMuscleLastTrained(db, OWNER_USER_ID);

    expect(result).toEqual([{ slug: "triceps", lastTrainedAt: laterLoggedAt.toISOString(), wasPrimary: false }]);
  });

  it("returns one row per muscle, covering both trained and untrained muscles together", async () => {
    const trained = await insertMuscle("back");
    await insertMuscle("calves");
    const exercise = await insertTestExercise(db);
    await linkExerciseMuscle(exercise.id, trained.id, "primary");
    await logSet(exercise.id, new Date("2026-09-01T10:00:00Z"));

    const result = await computeMuscleLastTrained(db, OWNER_USER_ID);

    expect(result).toHaveLength(2);
    const bySlug = Object.fromEntries(result.map((r) => [r.slug, r]));
    expect(bySlug.back!.lastTrainedAt).not.toBeNull();
    expect(bySlug.calves!.lastTrainedAt).toBeNull();
  });
});

/** The in-memory implementation this service replaced: every logged set joined to its muscles,
 *  newest first, reduced in JavaScript. Kept as the reference for the same-output check. */
async function referenceLastTrained(db: LiftrDb, userId: string) {
  const [allMuscles, rows] = await Promise.all([
    db.query.muscles.findMany(),
    db
      .select({ muscleSlug: muscles.slug, role: exerciseMuscles.role, loggedAt: sets.loggedAt })
      .from(sets)
      .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
      .innerJoin(exercises, eq(workoutExercises.exerciseId, exercises.id))
      .innerJoin(exerciseMuscles, eq(exerciseMuscles.exerciseId, exercises.id))
      .innerJoin(muscles, eq(exerciseMuscles.muscleId, muscles.id))
      .where(eq(sets.userId, userId))
      .orderBy(desc(sets.loggedAt)),
  ]);
  const latest = new Map<string, { loggedAt: Date; role: string }>();
  for (const r of rows) if (!latest.has(r.muscleSlug)) latest.set(r.muscleSlug, { loggedAt: r.loggedAt, role: r.role });
  return allMuscles.map((m) => {
    const found = latest.get(m.slug);
    return {
      slug: m.slug,
      lastTrainedAt: found ? found.loggedAt.toISOString() : null,
      wasPrimary: found ? found.role === "primary" : true,
    };
  });
}

describe("computeMuscleLastTrained same output as the in-memory reference", () => {
  it("matches on a multi-user history with warm-ups, unfinished workouts and an untrained muscle", async () => {
    const other = await insertTestUser(db);
    await buildHistoryFixture(db, { userIds: [OWNER_USER_ID, other.id], workoutsPerUser: 60, setsPerWorkout: 12 });

    for (const userId of [OWNER_USER_ID, other.id]) {
      const actual = await computeMuscleLastTrained(db, userId);
      const expected = await referenceLastTrained(db, userId);
      expect(actual).toEqual(expected);
      expect(actual.some((r) => r.lastTrainedAt === null)).toBe(true);
      expect(actual.some((r) => r.lastTrainedAt !== null)).toBe(true);
    }
  });

  it("does not report a muscle another user trained", async () => {
    const other = await insertTestUser(db);
    await buildHistoryFixture(db, { userIds: [other.id], workoutsPerUser: 5, setsPerWorkout: 6 });

    const result = await computeMuscleLastTrained(db, OWNER_USER_ID);

    expect(result.every((r) => r.lastTrainedAt === null && r.wasPrimary)).toBe(true);
  });
});
