/**
 * Server-side rank recompute, run here so results are consistent and cheap to re-derive. Pure
 * orchestration: all the actual math (e1RM, tier resolution, next-target search) lives in
 * @liftr/shared and is unit-tested there; this file only fetches the rows (via
 * rankRepository.ts) and calls it. Always safe to re-run: `ranks` and `prs` are derived caches,
 * never the source of truth.
 */
import { isDeepStrictEqual } from "node:util";
import type { LiftrDb } from "@liftr/db";
import {
  estimateE1rm,
  rankSkillScore,
  nextLoadTarget,
  nextTargetAtOrdinal,
  ordinal,
  type StandardThreshold,
  type PeakSnapshot,
  type PlausibilityReason,
} from "@liftr/shared";
import {
  bandOn,
  computeRankCore,
  diffRows,
  latestOf,
  previousState,
  PEAK_ELIGIBILITY_FLOOR,
  PR_ELIGIBILITY_FLOOR,
  keepClimbBack,
  replacedEvent,
  replayHistory,
  summarizeHistory,
  type RankBandPosition,
  type ScoredEntry,
} from "./rankAlgorithm.js";
import { findAllBodyweightLogs, findLatestBodyweightLog } from "../repositories/bodyweightRepository.js";
import type { DbClient } from "../repositories/dbClient.js";
import {
  deletePrsById,
  deleteRank,
  deleteRankEventsById,
  findBestPrByKind,
  findPrsByExerciseId,
  findRankEventsByExerciseId,
  findExerciseById,
  findLoggedSetsForExercise,
  findRankByExerciseId,
  findRankEventsSince,
  findStandardsForExercise,
  insertPr,
  insertRankEvent,
  upsertRank,
} from "../repositories/rankRepository.js";
import { readJsonSetting } from "../repositories/settingsRepository.js";
import type { Profile } from "../routes/settings.js";

/** No bodyweight-tracking UI exists yet: fall back to a configurable default. */
const FALLBACK_BODYWEIGHT_KG = 75;

function fallbackBodyweightKg(db: DbClient, userId: string): number {
  const defaultKg = readJsonSetting<number>(db, userId, "defaultBodyweightKg");
  return defaultKg != null ? Number(defaultKg) : FALLBACK_BODYWEIGHT_KG;
}

export function getCurrentBodyweightKg(db: DbClient, userId: string): number {
  return findLatestBodyweightLog(db, userId).sync()?.weightKg ?? fallbackBodyweightKg(db, userId);
}

/** The bodyweight that was on record on a day: the last entry up to that day, else the first one
 *  after it. A rebuild replays with it so that a later weight gain does not shrink an old peak. */
function bodyweightKgByDay(db: DbClient, userId: string): (day: Date) => number {
  const logs = findAllBodyweightLogs(db, userId).sync();
  const fallback = fallbackBodyweightKg(db, userId);
  return (day) => {
    const date = day.toISOString().slice(0, 10);
    return (logs.filter((log) => log.date <= date).at(-1) ?? logs[0])?.weightKg ?? fallback;
  };
}

/**
 * Which standards population to rank against. Defaults to "male" when the onboarding profile
 * question is unanswered: the same population ANCHOR_STANDARDS was calibrated against before
 * FEMALE_ANCHOR_STANDARDS existed, so an unset profile keeps today's behavior rather than
 * silently guessing.
 */
export function getUserSex(db: DbClient, userId: string): "male" | "female" {
  const profile = readJsonSetting<Profile>(db, userId, "profile");
  return profile?.sex ?? "male";
}

export interface RecomputeResult {
  rankedUp: boolean;
  newPr: { kind: string; value: number } | null;
  tier: string;
  division: number;
  /** LP within the current tier/division band, 0-100: returned on every recompute, not just
   *  rank-ups, so the client can animate the in-session rank bar on every logged set, not only
   *  the rare moment it crosses a division. */
  lp: number;
  /** LP before this set, so the client knows how far to animate from. Only meaningful when
   *  compared against `lp` for the *same* tier/division: a rank-up resets the band, so the
   *  client treats rankedUp as "bar fills to 100 then resets", not "prevLp -> lp directly". */
  prevLp: number;
}

/**
 * Recompute one exercise's rank from its full set history, detect PRs, and persist both.
 * Called after every finished workout, once per touched exercise (see services/syncService.ts).
 */
export async function recomputeRankForExercise(
  db: LiftrDb,
  userId: string,
  exerciseId: string,
  plausibilityMultiplier = 1,
  plausibilityReason: PlausibilityReason | null = null,
): Promise<RecomputeResult | null> {
  // "Read the previous rank and PR, decide, write" must not interleave with a second recompute, or
  // both report the same rank-up. `immediate` takes the write lock before the first read.
  return db.transaction(
    (tx) => recomputeRankInTransaction(tx, userId, exerciseId, plausibilityMultiplier, plausibilityReason),
    { behavior: "immediate" },
  );
}

type LoggedSet = ReturnType<ReturnType<typeof findLoggedSetsForExercise>["all"]>[number];
type ScoredSet = LoggedSet & ScoredEntry;

/** The exercise and its thresholds, or null when nothing can rank it (e.g. plank). */
function loadRankedExercise(db: DbClient, userId: string, exerciseId: string) {
  const exercise = findExerciseById(db, exerciseId).sync();
  if (!exercise) return null;

  const thresholdRows = findStandardsForExercise(db, exerciseId, getUserSex(db, userId)).sync();
  if (thresholdRows.length === 0) return null;

  const thresholds: StandardThreshold[] = thresholdRows.map((t) => ({
    tier: t.tier,
    division: t.division,
    threshold: t.threshold,
    trust: t.trust,
  }));
  return { exercise, thresholds, metric: thresholdRows[0]!.metric };
}

type RankedExercise = NonNullable<ReturnType<typeof loadRankedExercise>>;

/**
 * `value` drives tier/rank resolution and picks which set is "best": it uses rank's own skill-score
 * curve, NOT Epley. `metric` is the Epley e1RM estimate (reps for a rep-based exercise) that is
 * stored for display and PR tracking. The two can diverge: a high-rep set can be the rank-best set
 * while a heavier set holds the higher e1RM. See rankSkillScore's doc comment.
 */
function scoreSet(set: LoggedSet, { exercise, metric }: RankedExercise, bodyweightKg: number): ScoredSet {
  const scored = { ...set, at: set.loggedAt, multiplier: set.plausibilityMultiplier ?? 1 };
  if (metric === "reps") return { ...scored, value: set.reps, metric: set.reps };

  const load = exercise.isBodyweight
    ? bodyweightKg * (exercise.bodyweightLeverage ?? 1) + (set.weightKg ?? 0)
    : (set.weightKg ?? 0);
  return { ...scored, value: rankSkillScore(load, set.reps) / bodyweightKg, metric: estimateE1rm(load, set.reps).e1rm };
}

/** Next-target predictions follow the current band, not the freshly resolved naive value: a
 *  softened display would otherwise show a next target the lifter has already cleared. */
function nextTargets(
  { thresholds, metric }: RankedExercise,
  currentBand: RankBandPosition,
  bodyweightKg: number,
  preferredReps: number,
) {
  const next = nextTargetAtOrdinal(thresholds, ordinal(currentBand.tier, currentBand.division));
  const load = metric === "load_ratio" && next ? nextLoadTarget(next.threshold, bodyweightKg, preferredReps) : null;
  return {
    nextTargetWeightKg: load?.weightKg ?? null,
    nextTargetReps: load ? load.reps : metric === "reps" ? (next?.threshold ?? null) : null,
  };
}

function peakColumns(peak: PeakSnapshot | null) {
  return {
    peakTier: peak?.tier ?? null,
    peakDivision: peak?.division ?? null,
    peakLp: peak?.lp ?? null,
    peakE1rm: peak?.e1rm ?? null,
    peakAchievedAt: peak ? new Date(peak.achievedAt) : null,
  };
}

function prKindFor(metric: RankedExercise["metric"]) {
  return metric === "reps" ? "reps" : "e1rm";
}

/** `recomputeRankForExercise` for a caller that already holds a transaction. Synchronous, because
 *  better-sqlite3 commits as soon as the transaction callback returns. */
export function recomputeRankInTransaction(
  tx: DbClient,
  userId: string,
  exerciseId: string,
  plausibilityMultiplier = 1,
  plausibilityReason: PlausibilityReason | null = null,
): RecomputeResult | null {
  const ranked = loadRankedExercise(tx, userId, exerciseId);
  if (!ranked) return null;

  const bodyweightKg = getCurrentBodyweightKg(tx, userId);
  const entries = findLoggedSetsForExercise(tx, userId, exerciseId)
    .all()
    .map((s) => scoreSet(s, ranked, bodyweightKg));
  // Which sets may count toward peak and PR follows from each set's own stored verdict, so a set
  // that was once judged implausible stays out of every later recompute.
  const history = summarizeHistory(entries);
  if (!history) return null;
  const { best, bestDayKey, dailyBest, recordBest } = history;
  // The arguments are the verdict of the session that triggered this recompute: such a flagged
  // session never moves the peak or reports a record.
  const peakEligible = history.peakEligible && plausibilityMultiplier >= PEAK_ELIGIBILITY_FLOOR;
  const prEligible = plausibilityMultiplier >= PR_ELIGIBILITY_FLOOR;

  const previousRank = findRankByExerciseId(tx, userId, exerciseId).sync();

  // Ratchet-only peak snapshot: peak is locked in at the moment it's achieved and never
  // recomputed retroactively against today's bodyweight, so a legitimate bodyweight increase
  // alone can never erase a peak. `storedPeak` is null for a brand-new exercise (or one with no
  // prior peak yet): `ratchetPeak`'s own corroboration gate applies here exactly like
  // everywhere else, so a genuinely first-ever session does NOT seed a peak by itself; it stays
  // null until a second, separate day matches or exceeds it.
  const storedPeak =
    previousRank?.peakTier != null &&
    previousRank.peakDivision != null &&
    previousRank.peakLp != null &&
    previousRank.peakE1rm != null &&
    previousRank.peakAchievedAt != null
      ? {
          tier: previousRank.peakTier,
          division: previousRank.peakDivision,
          lp: previousRank.peakLp,
          e1rm: previousRank.peakE1rm,
          achievedAt: previousRank.peakAchievedAt.getTime(),
        }
      : null;

  // Dated by the sets that count, as in a rebuild. Sets of a workout that is still open count only
  // once a finished workout follows them, so a recompute does not date a row ahead of the next
  // rebuild. Without a finished workout, all sets date it.
  const counted = new Set(countedSets(findLoggedSetsForExercise(tx, userId, exerciseId).all()).map((s) => s.id));
  const dating = entries.filter((e) => counted.has(e.id));
  const { lastTrainedAt, newTraining, previousCurrentBand } = previousState(previousRank, dating.length > 0 ? dating : entries);

  // `rankedUp` is a *peak* advancing, not the displayed current band changing.
  //
  // The recovery gain applies only when the current band was below the peak before a new training,
  // and only that gain is throttled by `plausibilityMultiplier`: a lifter fully caught up who hits a
  // genuine new PR must see it immediately.
  const { rank, peak, rankedUp, currentBand } = computeRankCore({
    thresholds: ranked.thresholds,
    dailyBest,
    bestValue: best.value,
    peakMetricValue: best.metric,
    bestDayKey,
    bestAchievedAtMs: best.at.getTime(),
    storedPeak,
    previousCurrentBand,
    peakEligible,
    plausibilityMultiplier,
    newTraining,
  });

  // Read-only history of this rank-up. Fires exactly once per genuine peak tier/division change,
  // never per set logged and never on a decay-only recompute.
  if (rankedUp && peak) {
    insertRankEvent(tx, userId, {
      exerciseId,
      tier: peak.tier,
      division: peak.division,
      occurredAt: best.at,
      plausibilityReason,
    }).run();
  }

  upsertRank(tx, userId, {
    exerciseId,
    ...currentBand,
    e1rm: best.metric,
    trust: rank.trust,
    ...nextTargets(ranked, currentBand, bodyweightKg, best.reps),
    ...peakColumns(peak),
    lastTrainedAt,
  }).run();

  // PR detection: a new best e1RM (or rep count), taken only from sets that clear
  // PR_ELIGIBILITY_FLOOR. `metric` itself is never discounted (unlike XP/LP).
  const prKind = prKindFor(ranked.metric);
  const existingPr = findBestPrByKind(tx, userId, exerciseId, prKind).sync();
  let newPr: RecomputeResult["newPr"] = null;
  if (prEligible && recordBest && (!existingPr || recordBest.metric > existingPr.value)) {
    insertPr(tx, userId, {
      exerciseId,
      kind: prKind,
      value: recordBest.metric,
      setId: recordBest.id,
      achievedAt: recordBest.at,
    }).run();
    newPr = { kind: prKind, value: recordBest.metric };
  }

  const shown = bandOn(findRankByExerciseId(tx, userId, exerciseId).sync()!, new Date());
  return { rankedUp, newPr, ...shown, prevLp: previousCurrentBand?.lp ?? 0 };
}

/**
 * The finished workouts, oldest first, each with the sets that its finish counted first. Sets of a
 * workout that is still open or was cancelled count from the next finished session on, as in the
 * live path. Without such a session they do not count.
 */
function sessionsInOrder(loggedSets: LoggedSet[]) {
  const finished = new Map<string, { at: Date; multiplier: number; sets: LoggedSet[] }>();
  const unfinished: LoggedSet[] = [];
  for (const set of loggedSets) {
    if (!set.endedAt) {
      unfinished.push(set);
      continue;
    }
    const session = finished.get(set.workoutId);
    if (session) session.sets.push(set);
    else finished.set(set.workoutId, { at: set.endedAt, multiplier: set.plausibilityMultiplier ?? 1, sets: [set] });
  }

  const sessions = [...finished.entries()]
    .sort(([idA, a], [idB, b]) => a.at.getTime() - b.at.getTime() || idA.localeCompare(idB))
    .map(([, session]) => session);
  for (const set of unfinished) sessions.find((s) => s.at >= set.loggedAt)?.sets.push(set);
  return sessions;
}

/** The sets that count toward rank, peak and records: what `rebuildExercise` replays. */
export function countedSets(loggedSets: LoggedSet[]): LoggedSet[] {
  return sessionsInOrder(loggedSets).flatMap((session) => session.sets);
}

/**
 * Derives one user's rank, peak, rank events and PRs for one exercise from the history that exists,
 * for use after history was removed or judged implausible. Unlike a recompute it takes no peak, event
 * or PR on trust from the stored rows, so it can lower them. On the same history it gives the same
 * rows again. It stores no decay.
 */
export async function rebuildExercise(db: LiftrDb, userId: string, exerciseId: string): Promise<void> {
  db.transaction((tx) => rebuildExerciseInTransaction(tx, userId, exerciseId), { behavior: "immediate" });
}

export function rebuildExerciseInTransaction(tx: DbClient, userId: string, exerciseId: string): void {
  const loggedSets = findLoggedSetsForExercise(tx, userId, exerciseId).all();
  const ranked = loadRankedExercise(tx, userId, exerciseId);
  const storedPrs = findPrsByExerciseId(tx, userId, exerciseId).sync();
  // History without thresholds cannot be judged, so what is stored stays, except a PR whose set is
  // gone.
  if (!ranked && loggedSets.length > 0) {
    const orphaned = storedPrs.filter((p) => p.setId == null).map((p) => p.id);
    if (orphaned.length > 0) deletePrsById(tx, userId, orphaned).run();
    return;
  }

  const storedRank = findRankByExerciseId(tx, userId, exerciseId).sync();
  const storedEvents = findRankEventsByExerciseId(tx, userId, exerciseId).sync();

  const bodyweightKg = getCurrentBodyweightKg(tx, userId);
  const bodyweightKgOn = bodyweightKgByDay(tx, userId);
  const sessions = ranked ? sessionsInOrder(loggedSets) : [];
  const score = (set: LoggedSet, kg: number) => scoreSet(set, ranked!, kg);
  const entries = sessions.flatMap((s) => s.sets).map((set) => score(set, bodyweightKg));
  const history = summarizeHistory(entries);
  const replay = replayHistory(
    sessions.map((s) => ({ ...s, kg: bodyweightKgOn(s.at) })),
    score,
    ranked?.thresholds ?? [],
  );

  const events = diffRows(
    storedEvents,
    replay.rankUps,
    (e) => `${e.occurredAt.getTime()}|${e.tier}|${e.division}`,
    (u) => `${u.entry.at.getTime()}|${u.tier}|${u.division}`,
  );
  if (events.staleIds.length > 0) deleteRankEventsById(tx, userId, events.staleIds).run();
  for (const { entry, tier, division } of events.missing) {
    // The reason is stored on the event only, so a replaced event hands it on.
    const replaced = replacedEvent(storedEvents, entry.at);
    insertRankEvent(tx, userId, {
      exerciseId,
      tier,
      division,
      occurredAt: entry.at,
      plausibilityReason: replaced?.plausibilityReason ?? null,
    }).run();
  }

  const prKind = prKindFor(ranked?.metric ?? "load_ratio");
  const records = diffRows(
    storedPrs,
    replay.records,
    (p) => `${p.setId}|${p.kind}|${p.value}`,
    (e) => `${e.id}|${prKind}|${e.metric}`,
  );
  if (records.staleIds.length > 0) deletePrsById(tx, userId, records.staleIds).run();
  for (const entry of records.missing) {
    insertPr(tx, userId, { exerciseId, kind: prKind, value: entry.metric, setId: entry.id, achievedAt: entry.at }).run();
  }

  if (!ranked || !history) {
    deleteRank(tx, userId, exerciseId).run();
    return;
  }

  const { best, bestDayKey, dailyBest } = history;
  const { rank, currentBand } = computeRankCore({
    thresholds: ranked.thresholds,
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
    newTraining: false,
  });
  const band = keepClimbBack(currentBand, storedRank);
  const row = {
    exerciseId,
    ...band,
    e1rm: best.metric,
    trust: rank.trust,
    ...nextTargets(ranked, band, bodyweightKg, best.reps),
    ...peakColumns(replay.peak),
    lastTrainedAt: latestOf(entries.map((e) => e.at)),
  };
  if (!storedRank || !isDeepStrictEqual({ ...storedRank, ...row }, storedRank)) upsertRank(tx, userId, row).run();
}

export interface RankEventsByWeekday {
  /** JS `Date.getDay()`-indexed: 0 = Sunday ... 6 = Saturday, same convention as the client's
   *  existing `DAY_ABBR` table (useWorkoutFinish.ts): kept identical so a future caller never
   *  has to remap between the two. */
  weekday: number;
  count: number;
  /** Count of this weekday's rank-ups whose originating workout was plausibility-flagged: lets
   *  the client mute a day's dot when every rank-up logged that day was discounted, without
   *  omitting the day's existence outright the way dropping it from `count` entirely would. */
  flaggedCount: number;
}

/**
 * Rank-ups grouped by weekday over the current rolling week, for the "Rangaufstiege" calendar
 * strip: repository fetches the raw rows, this reduces them, the same split
 * `readinessService.ts`'s `computeMuscleLastTrained` already uses. Always returns all 7 weekdays
 * (zero-filled), so the client can render a fixed 7-cell strip without gaps.
 */
export async function computeRankEventsByWeekday(db: LiftrDb, userId: string, days = 7): Promise<RankEventsByWeekday[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const rows = await findRankEventsSince(db, userId, since);

  const counts = new Array<number>(7).fill(0);
  const flagged = new Array<number>(7).fill(0);
  for (const r of rows) {
    const weekday = r.occurredAt.getDay();
    counts[weekday]!++;
    if (r.plausibilityReason != null) flagged[weekday]!++;
  }
  return counts.map((count, weekday) => ({ weekday, count, flaggedCount: flagged[weekday]! }));
}
