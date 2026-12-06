import { runs, sets, workoutExercises, workouts, type LiftrDb } from "@liftr/db";
import type { DbClient } from "./dbClient.js";
import { and, eq, isNotNull, sql } from "drizzle-orm";

/** Every logged set's XP-relevant fields, across every finished workout this user has. The history
 *  list shows finished workouts only, so the XP total counts the same ones. */
export function findAllSetsForXp(db: DbClient, userId: string) {
  return db
    .select({
      id: sets.id,
      workoutId: workouts.id,
      weightKg: sets.weightKg,
      reps: sets.reps,
      isWarmup: sets.isWarmup,
      loggedAt: sets.loggedAt,
      exerciseId: workoutExercises.exerciseId,
      plausibilityMultiplier: workouts.plausibilityMultiplier,
    })
    .from(sets)
    .innerJoin(workoutExercises, eq(sets.workoutExerciseId, workoutExercises.id))
    .innerJoin(workouts, eq(workoutExercises.workoutId, workouts.id))
    .where(and(eq(sets.userId, userId), isNotNull(workouts.endedAt)));
}

/** Sum of the per-workout consistency/variety XP bonuses, each rounded to whole XP first (as every
 *  screen shows them), across every *finished* workout
 *  (`endedAt` not null) this user has. `coalesce(..., 0)` guards the case where this user has no
 *  finished workouts at all: SQL `SUM()` over zero rows yields `null`, not `0`, which would
 *  otherwise propagate into `getXpSummary`'s total as `NaN`. */
export async function findTotalSessionBonusXp(
  db: LiftrDb,
  userId: string,
): Promise<{ totalConsistencyBonusXp: number; totalVarietyBonusXp: number }> {
  const [row] = await db
    .select({
      totalConsistencyBonusXp: sql<number>`coalesce(sum(round(${workouts.consistencyBonusXp})), 0)`,
      totalVarietyBonusXp: sql<number>`coalesce(sum(round(${workouts.varietyBonusXp})), 0)`,
    })
    .from(workouts)
    .where(and(eq(workouts.userId, userId), isNotNull(workouts.endedAt)));

  return {
    totalConsistencyBonusXp: row?.totalConsistencyBonusXp ?? 0,
    totalVarietyBonusXp: row?.totalVarietyBonusXp ?? 0,
  };
}

/** Every logged run's XP-relevant fields, across every run this user has ever logged. No join
 *  needed: unlike `findAllSetsForXp`'s three-way join, every field `computeRunXp` (@liftr/shared)
 *  needs lives directly on `runs` itself. `plausibilityMultiplier` is `null` in the DB for a
 *  manual run (the plausibility gate never runs against one): callers must map that to `1` (full
 *  credit), never `0`, when building a `RunXpInput` (Ruling 5). */
export function findAllRunsForXp(db: LiftrDb, userId: string) {
  return db
    .select({
      id: runs.id,
      distanceM: runs.distanceM,
      durationS: runs.durationS,
      startedAt: runs.startedAt,
      plausibilityMultiplier: runs.plausibilityMultiplier,
      source: runs.source,
      // Omitting this would silently price every walk (and "other" cardio) as a run: see
      // runXp.ts's activity-aware base rate and decay-key namespacing.
      activityType: runs.activityType,
    })
    .from(runs)
    .where(eq(runs.userId, userId));
}
