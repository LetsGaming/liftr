import { and, desc, eq, gte, isNotNull, lt, sql } from "drizzle-orm";
import { runs, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";

export function findFinishedWorkoutsPage(db: LiftrDb, userId: string, before: Date, limit: number) {
  return db.query.workouts.findMany({
    where: and(eq(workouts.userId, userId), isNotNull(workouts.endedAt), lt(workouts.startedAt, before)),
    orderBy: desc(workouts.startedAt),
    limit,
    with: { workoutExercises: { with: { sets: true, exercise: true } }, routine: true },
  });
}

/** One row per finished workout that ended at or after `since`, with its total volume (warm-ups
 *  and a missing weight count as in the history feed: weight times reps, a missing weight as 0). */
export async function findWorkoutVolumesSince(db: LiftrDb, userId: string, since: Date) {
  const rows = await db
    .select({
      endedAt: workouts.endedAt,
      volumeKg: sql<number>`coalesce(sum(coalesce(${sets.weightKg}, 0) * ${sets.reps}), 0)`,
    })
    .from(workouts)
    .leftJoin(workoutExercises, eq(workoutExercises.workoutId, workouts.id))
    .leftJoin(sets, eq(sets.workoutExerciseId, workoutExercises.id))
    .where(and(eq(workouts.userId, userId), isNotNull(workouts.endedAt), gte(workouts.endedAt, since)))
    .groupBy(workouts.id);
  return rows.map((r) => ({ endedAt: r.endedAt!, volumeKg: Number(r.volumeKg) }));
}

export function findRecentRunsPage(db: LiftrDb, userId: string, before: Date, limit: number) {
  return db.query.runs.findMany({
    where: and(eq(runs.userId, userId), lt(runs.startedAt, before)),
    orderBy: desc(runs.startedAt),
    limit,
  });
}

export function findSetHistoryForExercise(db: LiftrDb, userId: string, exerciseId: string, limit = 200) {
  return db
    .select({
      setIndex: sets.setIndex,
      weightKg: sets.weightKg,
      reps: sets.reps,
      loggedAt: sets.loggedAt,
      isWarmup: sets.isWarmup,
    })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .where(and(eq(workoutExercises.exerciseId, exerciseId), eq(sets.userId, userId)))
    .orderBy(desc(sets.loggedAt))
    .limit(limit);
}
