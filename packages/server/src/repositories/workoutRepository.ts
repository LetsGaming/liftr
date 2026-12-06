import { and, desc, eq, lt } from "drizzle-orm";
import { exerciseMuscles, exercises, muscles, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import type { DbClient } from "./dbClient.js";

export function findWorkoutById(db: DbClient, userId: string, id: string) {
  return db.query.workouts.findFirst({ where: and(eq(workouts.userId, userId), eq(workouts.id, id)) });
}

export function findWorkoutByClientId(db: LiftrDb, userId: string, clientId: string) {
  return db.query.workouts.findFirst({ where: and(eq(workouts.userId, userId), eq(workouts.clientId, clientId)) });
}

export function findWorkoutWithExercises(db: DbClient, userId: string, id: string) {
  return db.query.workouts.findFirst({
    where: and(eq(workouts.userId, userId), eq(workouts.id, id)),
    with: { workoutExercises: true },
  });
}

/** `prs` is joined per-set (columns trimmed to just `id`) purely to derive a boolean isPr flag
 *  in the route handler: see routes/workouts.ts. Not exposed as a full PR ledger here. */
export function findWorkoutWithExercisesAndSets(db: DbClient, userId: string, id: string) {
  return db.query.workouts.findFirst({
    where: and(eq(workouts.userId, userId), eq(workouts.id, id)),
    with: {
      workoutExercises: {
        with: { exercise: true, sets: { with: { prs: { columns: { id: true } } } } },
      },
    },
  });
}

export interface NewWorkout {
  id?: string;
  clientId: string;
  routineId: string | null;
  startedAt: Date;
  pausedSeconds: number;
}

export function insertWorkout(db: DbClient, userId: string, values: NewWorkout) {
  const row = db
    .insert(workouts)
    .values({ ...values, userId })
    .returning()
    .get();
  if (!row) throw new Error("workout insert failed");
  return row;
}

export interface NewWorkoutExercise {
  id?: string;
  workoutId: string;
  exerciseId: string;
  orderIndex: number;
}

export function insertWorkoutExercises(db: DbClient, rows: NewWorkoutExercise[]) {
  if (rows.length === 0) return;
  db.insert(workoutExercises).values(rows).run();
}

/** `workout_exercises` has no `user_id` of its own (child-via-parent): ownership is enforced by
 *  joining through its parent workout, so a workout_exercise id belonging to another user's
 *  workout is invisible here, not just filtered from a list. */
export function findWorkoutExerciseById(db: DbClient, userId: string, id: string) {
  const row = db
    .select({ workoutExercise: workoutExercises })
    .from(workoutExercises)
    .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
    .where(and(eq(workoutExercises.id, id), eq(workouts.userId, userId)))
    .limit(1)
    .get();
  return row?.workoutExercise ?? null;
}

export async function insertWorkoutExercise(db: LiftrDb, values: Required<NewWorkoutExercise>) {
  const [row] = await db.insert(workoutExercises).values(values).returning();
  if (!row) throw new Error("workout_exercise insert failed");
  return row;
}

export function patchWorkout(
  db: DbClient,
  userId: string,
  id: string,
  patch: {
    endedAt?: Date;
    pausedSeconds?: number;
    notes?: string | null;
    plausibilityMultiplier?: number;
    consistencyBonusXp?: number;
    varietyBonusXp?: number;
  },
) {
  return db.update(workouts).set(patch).where(and(eq(workouts.userId, userId), eq(workouts.id, id)));
}

export function deleteWorkout(db: DbClient, userId: string, id: string) {
  return db.delete(workouts).where(and(eq(workouts.userId, userId), eq(workouts.id, id)));
}

/** Every exercise touched by at least one non-warmup set in this workout: the set a
 *  finish_workout sync item recomputes ranks for. */
export function findTouchedExerciseIds(db: DbClient, userId: string, workoutId: string) {
  return db
    .selectDistinct({ exerciseId: workoutExercises.exerciseId })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .where(and(eq(workoutExercises.workoutId, workoutId), eq(sets.isWarmup, false), eq(sets.userId, userId)));
}

/** The variety bonus's "previous session": the latest workout that ended before `endedBefore`.
 *  A workout that ended later but synced earlier does not count, and an unfinished one has no
 *  `endedAt` to match. Tie-broken by `startedAt` desc. */
export function findPreviousFinishedWorkout(db: DbClient, userId: string, endedBefore: Date) {
  const row = db
    .select()
    .from(workouts)
    .where(and(eq(workouts.userId, userId), lt(workouts.endedAt, endedBefore)))
    .orderBy(desc(workouts.endedAt), desc(workouts.startedAt))
    .limit(1)
    .get();
  return row ?? null;
}

/** Distinct primary-role muscle slugs trained in this workout: the variety bonus's "this
 *  session's muscles" side of the comparison. Primary-only matches this codebase's existing
 *  convention (see routineSuggestionRepository.ts's findPrimaryExerciseMusclesForMuscles) and the
 *  design spec's own resolution of its "primary vs. primary+secondary" open question: primary-only
 *  is the more conservative, less-gameable signal. Takes a workoutId already resolved/authorized by
 *  the caller (findWorkoutById et al.), so no separate userId scoping is needed here. */
export function findPrimaryMuscleSlugsForWorkout(db: DbClient, workoutId: string) {
  return db
    .selectDistinct({ muscleSlug: muscles.slug })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .innerJoin(exercises, eq(workoutExercises.exerciseId, exercises.id))
    .innerJoin(exerciseMuscles, eq(exerciseMuscles.exerciseId, exercises.id))
    .innerJoin(muscles, eq(exerciseMuscles.muscleId, muscles.id))
    .where(and(eq(workoutExercises.workoutId, workoutId), eq(exerciseMuscles.role, "primary")));
}
