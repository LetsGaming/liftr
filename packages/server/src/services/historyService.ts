import { computeSetXp, type Tier } from "@liftr/shared";
import type { LiftrDb } from "@liftr/db";
import { findFinishedWorkoutsPage, findRanksByExerciseIds, findRecentRunsPage } from "../repositories/historyRepository.js";

/** Unified reverse-chronological feed of finished workouts + runs. */
export interface HistoryItem {
  kind: "workout" | "run";
  id: string;
  at: Date;
  title: string | null;
  meta: Record<string, unknown>;
}

export interface HistoryPage {
  items: HistoryItem[];
  nextCursor: string | null;
}

/**
 * K-way-merge pagination across two sources (workouts, runs): each source is queried for up to
 * `limit` rows before the cursor, the results are merged and sorted, then trimmed to `limit`:
 * a correct approach because fetching the top `limit` from *each* source guarantees the true
 * top `limit` overall is present before the final slice, not just an approximation.
 */
export async function getHistoryPage(db: LiftrDb, userId: string, cursor: string | undefined, limit: number): Promise<HistoryPage> {
  const before = cursor ? new Date(cursor) : new Date(8640000000000000); // far future

  const [finishedWorkouts, recentRuns] = await Promise.all([
    findFinishedWorkoutsPage(db, userId, before, limit),
    findRecentRunsPage(db, userId, before, limit),
  ]);

  // XP per workout: reuses the same exercise/set data already joined above, keyed
  // by each exercise's *current* rank tier (not a historical snapshot; this is a purely-additive
  // gamification layer, not a strict ledger, so re-tiering an exercise later is fine to apply
  // retroactively rather than needing a migration to track it per-set).
  const usedExerciseIds = [...new Set(finishedWorkouts.flatMap((w) => w.workoutExercises.map((we) => we.exerciseId)))];
  const rankRows = await findRanksByExerciseIds(db, userId, usedExerciseIds);
  const tierByExercise = new Map(rankRows.map((r) => [r.exerciseId, r.tier as Tier]));

  const items: HistoryItem[] = [
    ...finishedWorkouts.map((w): HistoryItem => {
      const exerciseCount = w.workoutExercises.length;
      const allSets = w.workoutExercises.flatMap((we) => we.sets.map((s) => ({ ...s, exerciseId: we.exerciseId })));
      const volumeKg = allSets.reduce((sum, s) => sum + (s.weightKg ?? 0) * s.reps, 0);
      const perSetXp = allSets
        .filter((s) => !s.isWarmup)
        .reduce(
          (sum, s) => sum + computeSetXp(s.weightKg, s.reps, tierByExercise.get(s.exerciseId) ?? null, 1, w.plausibilityMultiplier ?? 1),
          0,
        );
      // Must match what the Finish Sequence showed for this exact session (xpService's
      // getXpSummary sums the same three terms across all workouts): otherwise a past workout's
      // history-feed XP figure silently disagrees with what the user was actually shown at finish
      // time. These two columns are frozen at finish-workout time (syncService) and always set for
      // any workout with `endedAt`: the `?? 0` here is purely to satisfy the schema's nullable
      // column type (null models an in-progress workout, which this query already excludes).
      const xp = perSetXp + (w.consistencyBonusXp ?? 0) + (w.varietyBonusXp ?? 0);
      return {
        kind: "workout",
        id: w.id,
        at: w.startedAt,
        // `routine` can be null (Quick Start has no routineId).
        title: w.routine?.name ?? null,
        meta: {
          exerciseCount,
          volumeKg,
          xp: Math.round(xp),
          // `at` is the start. A workout counts for the day it ended.
          endedAt: w.endedAt?.toISOString() ?? null,
          durationS: w.endedAt ? (w.endedAt.getTime() - w.startedAt.getTime()) / 1000 - w.pausedSeconds : null,
        },
      };
    }),
    ...recentRuns.map(
      (r): HistoryItem => ({
        kind: "run",
        id: r.id,
        at: r.startedAt,
        title: r.name,
        meta: {
          distanceM: r.distanceM,
          durationS: r.durationS,
          avgPaceSPerKm: r.avgPaceSPerKm,
          activityType: r.activityType,
        },
      }),
    ),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());

  const page = items.slice(0, limit);
  const nextCursor = page.length === limit ? page[page.length - 1]!.at.toISOString() : null;
  return { items: page, nextCursor };
}
