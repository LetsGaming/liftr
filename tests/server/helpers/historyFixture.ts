import { exerciseMuscles, exercises, muscles, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";

export interface HistoryFixtureOptions {
  userIds: string[];
  workoutsPerUser: number;
  setsPerWorkout: number;
  muscleCount?: number;
  exerciseCount?: number;
}

export interface HistoryFixture {
  muscleSlugs: string[];
  exerciseIds: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const START_MS = Date.UTC(2024, 0, 1);

/** A deterministic multi-user history. Every set has a distinct timestamp, so "most recent per
 *  muscle" has no ties. Every 5th set is a warm-up, every 20th workout is unfinished, and the last
 *  muscle is never trained. */
export async function buildHistoryFixture(db: LiftrDb, options: HistoryFixtureOptions): Promise<HistoryFixture> {
  const muscleCount = options.muscleCount ?? 12;
  const exerciseCount = options.exerciseCount ?? 30;

  const muscleRows = await db
    .insert(muscles)
    .values(Array.from({ length: muscleCount }, (_, i) => ({ slug: `m${i}`, svgRegionKey: `mb-m${i}` })))
    .returning();
  const exerciseRows = await db
    .insert(exercises)
    .values(
      Array.from({ length: exerciseCount }, (_, i) => ({
        slug: `ex${i}`,
        movementPattern: "push",
        isBodyweight: false,
      })),
    )
    .returning();
  const trainable = muscleRows.slice(0, muscleCount - 1);
  await db.insert(exerciseMuscles).values(
    exerciseRows.flatMap((ex, i) => [
      { exerciseId: ex.id, muscleId: trainable[i % trainable.length]!.id, role: "primary" as const },
      { exerciseId: ex.id, muscleId: trainable[(i + 3) % trainable.length]!.id, role: "secondary" as const },
      ...(i % 4 === 0 ? [{ exerciseId: ex.id, muscleId: trainable[(i + 5) % trainable.length]!.id, role: "secondary" as const }] : []),
    ]),
  );

  let tick = 0;
  for (const [userIndex, userId] of options.userIds.entries()) {
    const workoutValues = Array.from({ length: options.workoutsPerUser }, (_, w) => {
      const startedAt = new Date(START_MS + w * DAY_MS + userIndex * 1000);
      const unfinished = w % 20 === 19;
      return {
        userId,
        clientId: `fx-w-${userIndex}-${w}`,
        startedAt,
        endedAt: unfinished ? null : new Date(startedAt.getTime() + 3600_000),
        pausedSeconds: 0,
        plausibilityMultiplier: unfinished ? null : w % 7 === 0 ? 0.5 : 1,
        consistencyBonusXp: unfinished ? null : 10 + (w % 5),
        varietyBonusXp: unfinished ? null : 20 + (w % 3),
      };
    });
    const workoutRows = await db.insert(workouts).values(workoutValues).returning();
    const weValues = workoutRows.flatMap((w, wi) =>
      Array.from({ length: 3 }, (_, k) => ({
        workoutId: w.id,
        exerciseId: exerciseRows[(wi * 3 + k + userIndex) % exerciseRows.length]!.id,
        orderIndex: k,
      })),
    );
    const weRows = await db.insert(workoutExercises).values(weValues).returning();
    const setValues = weRows.flatMap((we, wei) => {
      const workoutIndex = Math.floor(wei / 3);
      const perExercise = Math.max(1, Math.round(options.setsPerWorkout / 3));
      return Array.from({ length: perExercise }, (_, s) => {
        tick += 1;
        return {
          userId,
          workoutExerciseId: we.id,
          setIndex: s,
          weightKg: s % 6 === 5 ? null : 20 + ((wei + s) % 12) * 5,
          reps: 5 + (s % 4),
          kind: tick % 5 === 0 ? ("warmup" as const) : ("normal" as const),
          isWarmup: tick % 5 === 0,
          loggedAt: new Date(START_MS + workoutIndex * DAY_MS + tick * 1000 + userIndex),
          clientId: `fx-s-${userIndex}-${tick}`,
        };
      });
    });
    for (let i = 0; i < setValues.length; i += 500) {
      await db.insert(sets).values(setValues.slice(i, i + 500));
    }
  }

  return { muscleSlugs: muscleRows.map((m) => m.slug), exerciseIds: exerciseRows.map((e) => e.id) };
}
