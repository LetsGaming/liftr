import { and, desc, eq, isNotNull, lt } from "drizzle-orm";
import { runs, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";

export function findFinishedWorkoutsPage(db: LiftrDb, userId: string, before: Date, limit: number) {
  return db.query.workouts.findMany({
    where: and(eq(workouts.userId, userId), isNotNull(workouts.endedAt), lt(workouts.startedAt, before)),
    orderBy: desc(workouts.startedAt),
    limit,
    with: { workoutExercises: { with: { sets: true, exercise: true } }, routine: true },
  });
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
