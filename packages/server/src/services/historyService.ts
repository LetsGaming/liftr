import { roundXp, type Tier } from "@liftr/shared";
import type { LiftrDb } from "@liftr/db";
import { findFinishedWorkoutsPage, findRecentRunsPage, findWorkoutVolumesSince } from "../repositories/historyRepository.js";
import { findAllRanks } from "../repositories/rankRepository.js";
import { findAllSetsForXp } from "../repositories/xpRepository.js";
import { workoutSetXp } from "./xpService.js";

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

export const WEEKLY_VOLUME_WEEKS = 8;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface WeeklyVolumeBucket {
  volumeKg: number;
  workoutCount: number;
}

/** Volume of finished workouts in rolling 7-day weeks that end now, oldest first: the last entry
 *  is the last 7 days. A workout counts for the week of its end. */
export async function getWeeklyVolume(db: LiftrDb, userId: string, now: Date = new Date()): Promise<WeeklyVolumeBucket[]> {
  const rows = await findWorkoutVolumesSince(db, userId, new Date(now.getTime() - WEEKLY_VOLUME_WEEKS * WEEK_MS));
  const weeks: WeeklyVolumeBucket[] = Array.from({ length: WEEKLY_VOLUME_WEEKS }, () => ({ volumeKg: 0, workoutCount: 0 }));
  for (const row of rows) {
    const weeksAgo = Math.floor((now.getTime() - row.endedAt.getTime()) / WEEK_MS);
    const bucket = weeks[WEEKLY_VOLUME_WEEKS - 1 - Math.max(0, weeksAgo)];
    if (!bucket || weeksAgo >= WEEKLY_VOLUME_WEEKS) continue;
    bucket.volumeKg += row.volumeKg;
    bucket.workoutCount += 1;
  }
  return weeks;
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

  // Per-set XP depends on every earlier set (repeat decay) and on each exercise's current rank
  // tier, so it is computed over the whole history, not the page: that is what makes a
  // workout's figure here match the one in the XP summary. The tier is the current one, not a
  // snapshot: this is a purely additive gamification layer, not a strict ledger.
  const [setRows, rankRows] = await Promise.all([findAllSetsForXp(db, userId), findAllRanks(db, userId)]);
  const setXpByWorkout = workoutSetXp(setRows, new Map(rankRows.map((r) => [r.exerciseId, r.tier as Tier])));

  const items: HistoryItem[] = [
    ...finishedWorkouts.map((w): HistoryItem => {
      const exerciseCount = w.workoutExercises.length;
      const allSets = w.workoutExercises.flatMap((we) => we.sets.map((s) => ({ ...s, exerciseId: we.exerciseId })));
      const volumeKg = allSets.reduce((sum, s) => sum + (s.weightKg ?? 0) * s.reps, 0);
      // The three parts are whole numbers, so this sum is what the finish screen showed for this
      // exact session. The two bonus columns are frozen at finish time and always set for a
      // workout with `endedAt`: the `?? 0` only satisfies the nullable column type.
      const xp = (setXpByWorkout.get(w.id) ?? 0) + roundXp(w.consistencyBonusXp ?? 0) + roundXp(w.varietyBonusXp ?? 0);
      return {
        kind: "workout",
        id: w.id,
        at: w.startedAt,
        // `routine` can be null (Quick Start has no routineId). A routine of another user (an old
        // row from before start-time ownership checks) shows no name.
        title: w.routine?.userId === userId ? w.routine.name : null,
        meta: {
          exerciseCount,
          volumeKg,
          xp,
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
