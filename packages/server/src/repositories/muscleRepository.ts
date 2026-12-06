import { eq, sql } from "drizzle-orm";
import { exerciseMuscles, exercises, muscles, sets, workoutExercises, type LiftrDb } from "@liftr/db";

export function findAllMuscles(db: LiftrDb) {
  return db.query.muscles.findMany();
}

/** One row per muscle this user has trained: the newest set that touched it and the role of that
 *  involvement. `role` is a bare column next to `max()`: SQLite documents that it then comes from
 *  the row that holds the maximum. `lastLoggedAtMs` is epoch milliseconds (the raw column value). */
export function findMuscleLastTrained(db: LiftrDb, userId: string) {
  return db
    .select({
      muscleSlug: muscles.slug,
      role: exerciseMuscles.role,
      lastLoggedAtMs: sql<number>`max(${sets.loggedAt})`,
    })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .innerJoin(exercises, eq(workoutExercises.exerciseId, exercises.id))
    .innerJoin(exerciseMuscles, eq(exerciseMuscles.exerciseId, exercises.id))
    .innerJoin(muscles, eq(exerciseMuscles.muscleId, muscles.id))
    .where(eq(sets.userId, userId))
    .groupBy(muscles.slug);
}
