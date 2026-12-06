/**
 * Server-side run-rank recompute: the run-analog of `rankService.ts`'s
 * `recomputeRankForExercise`. Same algorithm shape (scan full history -> track best value + a
 * daily-best map for corroboration -> resolve rank -> corroborate -> reconstruct stored peak ->
 * eligibility gates -> ratchet peak -> decay/recovery if untrained -> next-target -> insert rank
 * event if ranked up -> upsert rank -> PR detection/insert), adapted for cardio: a rank bucket
 * (a `RunCategory` for running's distance-ladder, or "all" for a single-speed activity like
 * walk/hike) instead of exercise, average speed (m/s, higher = better) instead of load-ratio/e1RM.
 * Always safe to re-run: `runRanks`/`runPrs` are derived caches, never the source of truth.
 *
 * Running Riegel-normalizes onto its bucket's exact distance before computing speed; single-speed
 * activities use the run's raw distance/duration average with no normalization at all, and are
 * additionally gated on `isRankEligible`: a run below that activity's minimum distance/duration
 * never enters the aggregate (still earns XP/streak, just not rank). See cardioActivities.ts.
 */
import { isDeepStrictEqual } from "node:util";
import { users, type LiftrDb } from "@liftr/db";
import {
  cardioActivity,
  isRankEligible,
  nearestRunCategory,
  nextTargetAtOrdinal,
  rankedCardioActivities,
  runRankValue,
  RUN_CATEGORY_DISTANCE_M,
  ordinal,
  type PeakSnapshot,
  type StandardThreshold,
  type RunPlausibilityReason,
  type RankBucket,
  type RankedActivityType,
} from "@liftr/shared";
import { NotFoundError } from "../lib/errors.js";
import {
  computeRankCore,
  diffRows,
  keepClimbBack,
  replacedEvent,
  PEAK_ELIGIBILITY_FLOOR,
  PR_ELIGIBILITY_FLOOR,
  replayHistory,
  summarizeHistory,
  type ScoredEntry,
} from "./rankAlgorithm.js";
import type { DbClient } from "../repositories/dbClient.js";
import {
  findRunStandardsForBucket,
  findLoggedRunsForBucket,
  findRunRankByBucket,
  upsertRunRank,
  findBestRunPrByKind,
  insertRunPr,
  insertRunRankEvent,
  findRunRankEventsForBucket,
  findRunPrsForBucket,
  deleteRunRank,
  deleteRunRankEventsById,
  deleteRunPrsById,
} from "../repositories/runRankRepository.js";
import { deleteRun, findRunById } from "../repositories/runRepository.js";
import { getUserSex, type RecomputeResult } from "./rankService.js";

/** A run's rank-comparable speed (m/s), dispatched by the activity's rank mode: Riegel-normalized
 *  onto the bucket's exact distance for a "distance-ladder" activity (running), or a plain
 *  distance/duration average for "single-speed" (walk/hike): see this file's module comment for
 *  why single-speed skips normalization entirely. */
function cardioSpeedMps(activityType: RankedActivityType, distanceM: number, durationS: number): number {
  const def = cardioActivity(activityType);
  if (def.rank.mode === "distance-ladder") return runRankValue(distanceM, durationS).speedMps;
  return distanceM / durationS;
}

/**
 * Recompute one activity's rank bucket from its full rank-eligible run history, detect PRs, and
 * persist both. Called after every finished/synced GPS-tracked run, once per touched bucket
 * (mirrors `recomputeRankForExercise`'s "once per touched exercise" call convention).
 */
export async function recomputeRunRank(
  db: LiftrDb,
  userId: string,
  bucket: RankBucket,
  activityType: RankedActivityType,
  plausibilityMultiplier = 1,
  plausibilityReason: RunPlausibilityReason | null = null,
): Promise<RecomputeResult | null> {
  return db.transaction(
    (tx) => recomputeRunRankInTransaction(tx, userId, bucket, activityType, plausibilityMultiplier, plausibilityReason),
    { behavior: "immediate" },
  );
}

type LoggedRun = ReturnType<typeof findLoggedRunsForBucket>[number];
type ScoredRun = LoggedRun & ScoredEntry;

/** The bucket's thresholds and this user's rank-eligible runs in it, scored by speed. */
function loadBucket(db: DbClient, userId: string, bucket: RankBucket, activityType: RankedActivityType) {
  const sex = getUserSex(db, userId);
  const thresholds: StandardThreshold[] = findRunStandardsForBucket(db, bucket, activityType)
    .sync()
    .filter((t) => t.sex === sex)
    .map((t) => ({ tier: t.tier, division: t.division, threshold: t.threshold, trust: t.trust }));

  const runs: ScoredRun[] = findLoggedRunsForBucket(db, userId, bucket, activityType, { rankEligibleOnly: true })
    // Single-speed activities additionally gate on the activity's minimum distance/duration: a
    // short walk still earns XP/streak, it just never enters the rank aggregate.
    .filter((r) => isRankEligible(activityType, r.distanceM, r.durationS))
    .map((r) => {
      const speedMps = cardioSpeedMps(activityType, r.distanceM, r.durationS);
      return { ...r, value: speedMps, metric: speedMps, at: r.startedAt, multiplier: r.plausibilityMultiplier ?? 1 };
    })
    // A degenerate historical row (distanceM<=0 or durationS<=0) produces a non-finite speed:
    // skip it so one bad row can't poison this bucket's whole rank with a NaN.
    .filter((r) => Number.isFinite(r.value));

  return { thresholds, runs };
}

function daysSince(runs: ScoredRun[]): number {
  const latestMs = runs.reduce((max, r) => Math.max(max, r.at.getTime()), 0);
  return Math.floor((Date.now() - latestMs) / (24 * 60 * 60 * 1000));
}

function peakColumns(peak: PeakSnapshot | null) {
  return {
    peakTier: peak?.tier ?? null,
    peakDivision: peak?.division ?? null,
    peakLp: peak?.lp ?? null,
    peakSpeedMps: peak?.e1rm ?? null,
    peakAchievedAt: peak ? new Date(peak.achievedAt) : null,
  };
}

/** The PR rows that one record run stands for. The "time" PR only exists for a distance-ladder
 *  bucket, where there is a fixed distance to divide by. It is the reciprocal of the normalized
 *  speed, not the run's wall-clock duration: an 8000m run in the "10k" bucket must not store its
 *  8K time as a 10K record. */
function recordsFor(run: ScoredRun, bucket: RankBucket, activityType: RankedActivityType) {
  const speed = { kind: "speed" as "speed" | "time", value: run.metric, runId: run.id, achievedAt: run.at };
  if (cardioActivity(activityType).rank.mode !== "distance-ladder" || bucket === "all") return [speed];
  return [speed, { ...speed, kind: "time" as const, value: RUN_CATEGORY_DISTANCE_M[bucket] / run.metric }];
}

/** `recomputeRunRank` for a caller that already holds a transaction. Synchronous, because
 *  better-sqlite3 commits as soon as the transaction callback returns. */
export function recomputeRunRankInTransaction(
  tx: DbClient,
  userId: string,
  bucket: RankBucket,
  activityType: RankedActivityType,
  plausibilityMultiplier = 1,
  plausibilityReason: RunPlausibilityReason | null = null,
): RecomputeResult | null {
  const { thresholds, runs } = loadBucket(tx, userId, bucket, activityType);
  if (thresholds.length === 0) {
    // A missing threshold table means every recompute for this bucket silently no-ops (import
    // still succeeds, XP/streak still credit: just no rank row) with no other trace anywhere,
    // so this is the only diagnostic signal an operator gets.
    console.warn(`recomputeRunRank: no standards rows for activityType=${activityType} bucket=${bucket}`);
    return null;
  }
  const history = summarizeHistory(runs);
  if (!history) return null;
  const { best, bestDayKey, dailyBest } = history;
  // As in rankService.ts: a flagged triggering run never moves the peak or reports a record.
  const peakEligible = history.peakEligible && plausibilityMultiplier >= PEAK_ELIGIBILITY_FLOOR;
  const recordBest = plausibilityMultiplier >= PR_ELIGIBILITY_FLOOR ? history.recordBest : null;

  const previousRank = findRunRankByBucket(tx, userId, bucket, activityType).sync();

  // Ratchet-only peak snapshot, reconstructed from the prior runRanks row. `e1rm` here holds the
  // rank-comparable speed (m/s): PeakSnapshot is metric-agnostic.
  const storedPeak =
    previousRank?.peakTier != null &&
    previousRank.peakDivision != null &&
    previousRank.peakLp != null &&
    previousRank.peakSpeedMps != null &&
    previousRank.peakAchievedAt != null
      ? {
          tier: previousRank.peakTier,
          division: previousRank.peakDivision,
          lp: previousRank.peakLp,
          e1rm: previousRank.peakSpeedMps,
          achievedAt: previousRank.peakAchievedAt.getTime(),
        }
      : null;

  const previousCurrentBand = previousRank
    ? { tier: previousRank.tier, division: previousRank.division, lp: previousRank.lp }
    : null;

  // Same mechanics as strength. Running has a single metric (speed), so `bestValue` and
  // `peakMetricValue` are the same number.
  const { rank, peak, rankedUp, currentBand } = computeRankCore({
    thresholds,
    dailyBest,
    bestValue: best.value,
    peakMetricValue: best.metric,
    bestDayKey,
    bestAchievedAtMs: best.at.getTime(),
    storedPeak,
    previousCurrentBand,
    peakEligible,
    plausibilityMultiplier,
    daysSinceLastTrained: daysSince(runs),
  });

  const nextTarget = nextTargetAtOrdinal(thresholds, ordinal(currentBand.tier, currentBand.division));

  if (rankedUp && peak) {
    insertRunRankEvent(tx, userId, {
      activityType,
      category: bucket,
      tier: peak.tier,
      division: peak.division,
      occurredAt: best.at,
      plausibilityReason,
    }).run();
  }

  upsertRunRank(tx, userId, bucket, activityType, {
    ...currentBand,
    bestSpeedMps: best.value,
    trust: rank.trust,
    nextTargetSpeedMps: nextTarget?.threshold ?? null,
    ...peakColumns(peak),
  }).run();

  // PR detection, only from runs that clear PR_ELIGIBILITY_FLOOR.
  let newPr: RecomputeResult["newPr"] = null;
  for (const record of recordBest ? recordsFor(recordBest, bucket, activityType) : []) {
    const existing = findBestRunPrByKind(tx, userId, bucket, activityType, record.kind).sync();
    const beats = !existing || (record.kind === "time" ? record.value < existing.value : record.value > existing.value);
    if (!beats) continue;
    insertRunPr(tx, userId, { activityType, category: bucket, ...record }).run();
    newPr ??= { kind: record.kind, value: record.value };
  }

  return {
    rankedUp,
    newPr,
    tier: currentBand.tier,
    division: currentBand.division,
    lp: currentBand.lp,
    prevLp: previousRank?.lp ?? 0,
  };
}

/** The run analog of rankService.ts's `rebuildExercise`: one user's rank, peak, rank events and PRs
 *  for one bucket, derived from the runs that exist. On the same runs it gives the same peak, events
 *  and PRs again. Only the current band can move later, with decay. */
export async function rebuildRunBucket(
  db: LiftrDb,
  userId: string,
  activityType: RankedActivityType,
  category: RankBucket,
): Promise<void> {
  db.transaction((tx) => rebuildRunBucketInTransaction(tx, userId, activityType, category), { behavior: "immediate" });
}

export function rebuildRunBucketInTransaction(
  tx: DbClient,
  userId: string,
  activityType: RankedActivityType,
  bucket: RankBucket,
): void {
  const { thresholds, runs } = loadBucket(tx, userId, bucket, activityType);
  // History without thresholds cannot be judged, so what is stored stays.
  if (thresholds.length === 0 && runs.length > 0) return;

  const storedRank = findRunRankByBucket(tx, userId, bucket, activityType).sync();
  const storedEvents = findRunRankEventsForBucket(tx, userId, bucket, activityType).sync();
  const storedPrs = findRunPrsForBucket(tx, userId, bucket, activityType).sync();

  const history = summarizeHistory(runs);
  const inOrder = [...runs].sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
  // A run's speed does not depend on the bodyweight.
  const replay = replayHistory(
    inOrder.map((run) => ({ sets: [run], multiplier: run.multiplier, kg: 0 })),
    (run) => run,
    thresholds,
  );

  const events = diffRows(
    storedEvents,
    replay.rankUps,
    (e) => `${e.occurredAt.getTime()}|${e.tier}|${e.division}`,
    (u) => `${u.entry.at.getTime()}|${u.tier}|${u.division}`,
  );
  if (events.staleIds.length > 0) deleteRunRankEventsById(tx, userId, events.staleIds).run();
  for (const { entry, tier, division } of events.missing) {
    const replaced = replacedEvent(storedEvents, entry.at);
    insertRunRankEvent(tx, userId, {
      activityType,
      category: bucket,
      tier,
      division,
      occurredAt: entry.at,
      plausibilityReason: replaced?.plausibilityReason ?? null,
    }).run();
  }

  const prKey = (p: { runId: string; kind: string; value: number }) => `${p.runId}|${p.kind}|${p.value}`;
  const records = diffRows(
    storedPrs,
    replay.records.flatMap((run) => recordsFor(run, bucket, activityType)),
    prKey,
    prKey,
  );
  if (records.staleIds.length > 0) deleteRunPrsById(tx, userId, records.staleIds).run();
  for (const record of records.missing) {
    insertRunPr(tx, userId, { activityType, category: bucket, ...record }).run();
  }

  if (!history) {
    deleteRunRank(tx, userId, bucket, activityType).run();
    return;
  }

  const { best, bestDayKey, dailyBest } = history;
  const { rank, currentBand } = computeRankCore({
    thresholds,
    dailyBest,
    bestValue: best.value,
    peakMetricValue: best.metric,
    bestDayKey,
    bestAchievedAtMs: best.at.getTime(),
    storedPeak: replay.peak,
    previousCurrentBand: null,
    // The replay already settled the peak. This call only places the current band.
    peakEligible: false,
    plausibilityMultiplier: 1,
    daysSinceLastTrained: daysSince(runs),
  });
  const band = keepClimbBack(currentBand, storedRank);
  const row = {
    ...band,
    bestSpeedMps: best.value,
    trust: rank.trust,
    nextTargetSpeedMps: nextTargetAtOrdinal(thresholds, ordinal(band.tier, band.division))?.threshold ?? null,
    ...peakColumns(replay.peak),
  };
  if (!storedRank || !isDeepStrictEqual({ ...storedRank, ...row }, storedRank)) {
    upsertRunRank(tx, userId, bucket, activityType, row).run();
  }
}

/** Deletes one run and rebuilds the rank bucket it counted in. A manual run never counts. */
export async function deleteRunAndRebuild(db: LiftrDb, userId: string, id: string): Promise<void> {
  db.transaction(
    (tx) => {
      const run = findRunById(tx, userId, id).sync();
      if (!run) throw new NotFoundError();
      deleteRun(tx, userId, id).run();

      const { mode } = cardioActivity(run.activityType).rank;
      if (mode === "none" || run.source === "manual") return;
      const bucket: RankBucket = mode === "distance-ladder" ? nearestRunCategory(run.distanceM) : "all";
      rebuildRunBucketInTransaction(tx, userId, run.activityType as RankedActivityType, bucket);
    },
    { behavior: "immediate" },
  );
}

/**
 * Recomputes every user's rank in every ranked cardio activity/bucket combination. Used by
 * `recompute.ts`'s force-recompute CLI and by server-boot self-heal (app.ts) after a standards
 * table rewrite, so both stay on this one loop.
 */
export async function recomputeAllCardioRanks(db: LiftrDb): Promise<{ recomputed: number; skipped: number }> {
  const allUsers = await db.select({ id: users.id }).from(users);
  let recomputed = 0;
  let skipped = 0;

  for (const user of allUsers) {
    for (const activity of rankedCardioActivities()) {
      const buckets = activity.rank.mode === "distance-ladder" ? activity.rank.categories : (["all"] as const);
      for (const bucket of buckets) {
        const result = await recomputeRunRank(db, user.id, bucket, activity.id);
        if (result) {
          recomputed++;
        } else {
          skipped++; // no rank-eligible activity yet, or no standards for this bucket
        }
      }
    }
  }

  return { recomputed, skipped };
}
