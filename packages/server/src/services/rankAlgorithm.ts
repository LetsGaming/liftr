/**
 * Shared core of `rankService.ts`'s `recomputeRankForExercise` and `runRankService.ts`'s
 * `recomputeRunRank`: resolve a candidate value against thresholds, corroborate it against the
 * rest of the day-keyed history, ratchet the stored peak, detect a genuine rank-up, and run
 * decay/recovery on the displayed current band. Everything metric-specific (extracting `value`
 * per row, next-target unit conversion, PR persistence) stays in the two call sites: this
 * function is pure, metric-agnostic, and does no I/O.
 */
import {
  resolveRank,
  ordinal,
  positionToBand,
  ratchetPeak,
  applySessionRecoveryGain,
  decayedBand,
  idleDays,
  type StandardThreshold,
  type PeakSnapshot,
  type RankResult,
  type Tier,
} from "@liftr/shared";

/**
 * Peak-eligibility floor: a set or run from a session whose stored plausibility multiplier is below
 * it never counts toward the best value, corroboration or the peak, as long as other history exists.
 */
export const PEAK_ELIGIBILITY_FLOOR = 0.3;

/**
 * PR hard-block floor: stricter than `PEAK_ELIGIBILITY_FLOOR`, because a PR is a permanent,
 * individually displayed claim. A set or run below it never produces a PR, also not at a later
 * recompute.
 */
export const PR_ELIGIBILITY_FLOOR = 0.5;

/** One set or run, scored for ranking. */
export interface ScoredEntry {
  id: string;
  /** The ranking value: higher is stronger. */
  value: number;
  /** The value that a PR and a peak snapshot carry: e1RM, reps or speed. */
  metric: number;
  at: Date;
  /** The stored plausibility multiplier of the entry's session, 1 when it was never judged. */
  multiplier: number;
}

/** Ties go to the more recent entry, so that the result does not depend on row order. */
function stronger<T extends ScoredEntry>(best: T | null, entry: T): T {
  return !best || entry.value > best.value || (entry.value === best.value && entry.at > best.at) ? entry : best;
}

/** A key per UTC calendar day. A replay with bodyweight changes takes it millions of times. */
function utcDay(at: Date): string {
  return String(Math.floor(at.getTime() / 86_400_000));
}

/** The running best entry and the best value of each day. */
function createTally<T extends ScoredEntry>() {
  const tally = {
    best: null as T | null,
    dailyBest: new Map<string, number>(),
    add(entry: T) {
      tally.best = stronger(tally.best, entry);
      const day = utcDay(entry.at);
      const previous = tally.dailyBest.get(day);
      if (previous == null || entry.value > previous) tally.dailyBest.set(day, entry.value);
    },
  };
  return tally;
}

/**
 * The best entry and the per-day bests that rank and peak are resolved from, plus the best entry
 * that may become a PR. Entries below the peak floor count only when there is nothing else, so that
 * a first flagged session still shows a current rank. It gets no peak then.
 */
export function summarizeHistory<T extends ScoredEntry>(entries: T[]) {
  const eligible = entries.filter((e) => e.multiplier >= PEAK_ELIGIBILITY_FLOOR);
  const peakEligible = eligible.length > 0;
  const tally = createTally<T>();
  for (const entry of peakEligible ? eligible : entries) tally.add(entry);
  let recordBest: T | null = null;
  for (const entry of entries) {
    if (entry.multiplier >= PR_ELIGIBILITY_FLOOR) recordBest = stronger(recordBest, entry);
  }
  const { best, dailyBest } = tally;
  return best ? { best, bestDayKey: utcDay(best.at), dailyBest, peakEligible, recordBest } : null;
}

export interface ReplaySession<R> {
  sets: R[];
  /** The session's verdict: it gates what the session's finish may change. */
  multiplier: number;
  /** The bodyweight that the session's finish valued the whole history with. */
  kg: number;
}

/**
 * Replays history one finished session at a time and returns the peak, the rank-ups and the records
 * that it supports. Nothing stored is read, so an unsupported peak cannot survive. Each step values
 * the whole history with one bodyweight, or equal lifts on different days would not corroborate
 * each other. The history is scored again only when that bodyweight changes: scoring it at every
 * step blocks the server for tens of seconds on a long history.
 */
export function replayHistory<R, T extends ScoredEntry>(
  sessions: ReplaySession<R>[],
  score: (set: R, kg: number) => T,
  thresholds: StandardThreshold[],
) {
  let recordMetric = -Infinity;
  let peak: PeakSnapshot | null = null;
  const rankUps: { entry: T; tier: Tier; division: number }[] = [];
  const records: T[] = [];

  const done: R[] = [];
  let kg: number | undefined;
  let eligible = createTally<T>();
  let recordBest: T | null = null;
  const count = (set: R) => {
    const entry = score(set, kg!);
    if (entry.multiplier >= PEAK_ELIGIBILITY_FLOOR) eligible.add(entry);
    if (entry.multiplier >= PR_ELIGIBILITY_FLOOR) recordBest = stronger(recordBest, entry);
  };

  for (const session of sessions) {
    if (session.kg !== kg) {
      kg = session.kg;
      eligible = createTally<T>();
      recordBest = null;
      done.forEach(count);
    }
    for (const set of session.sets) {
      done.push(set);
      count(set);
    }

    const { best, dailyBest } = eligible;
    if (best && session.multiplier >= PEAK_ELIGIBILITY_FLOOR) {
      const result = computeRankCore({
        thresholds,
        dailyBest,
        bestValue: best.value,
        peakMetricValue: best.metric,
        bestDayKey: utcDay(best.at),
        bestAchievedAtMs: best.at.getTime(),
        storedPeak: peak,
        previousCurrentBand: null,
        peakEligible: true,
        plausibilityMultiplier: 1,
        newTraining: false,
      });
      if (result.rankedUp && result.peak) {
        rankUps.push({ entry: best, tier: result.peak.tier, division: result.peak.division });
      }
      peak = result.peak;
    }
    // TypeScript does not see that `count` assigns `recordBest`.
    const record = recordBest as T | null;
    if (session.multiplier >= PR_ELIGIBILITY_FLOOR && record && record.metric > recordMetric) {
      recordMetric = record.metric;
      records.push(record);
    }
  }
  return { peak, rankUps, records };
}

/** The stored event whose plausibility reason a new event takes over: the one at the same moment,
 *  else one of the same day. An event of another day came from another session. */
export function replacedEvent<E extends { occurredAt: Date }>(stored: E[], at: Date): E | undefined {
  return (
    stored.find((e) => e.occurredAt.getTime() === at.getTime()) ?? stored.find((e) => utcDay(e.occurredAt) === utcDay(at))
  );
}

/** Which stored rows to delete and which to insert, so that rows that still hold keep their id. */
export function diffRows<E extends { id: string }, W>(
  stored: E[],
  wanted: W[],
  storedKey: (row: E) => string,
  wantedKey: (row: W) => string,
): { staleIds: string[]; missing: W[] } {
  const open = new Map(wanted.map((row) => [wantedKey(row), row]));
  const staleIds: string[] = [];
  for (const row of stored) {
    if (!open.delete(storedKey(row))) staleIds.push(row.id);
  }
  return { staleIds, missing: [...open.values()] };
}

export interface RankBandPosition {
  tier: Tier;
  division: number;
  lp: number;
}

export interface RankCoreResult {
  rank: RankResult;
  isPeakCorroborated: boolean;
  peak: PeakSnapshot | null;
  rankedUp: boolean;
  currentBand: RankBandPosition;
}

/** A tier/division/lp band as one ordered number. */
function position(band: { tier: Tier; division: number; lp: number }): number {
  return ordinal(band.tier, band.division) * 100 + band.lp;
}

/** The peak of a stored rank row, or null while nothing corroborated one. */
export function storedPeakBand(row: {
  peakTier: Tier | null;
  peakDivision: number | null;
  peakLp: number | null;
}): RankBandPosition | null {
  if (row.peakTier == null || row.peakDivision == null || row.peakLp == null) return null;
  return { tier: row.peakTier, division: row.peakDivision, lp: row.peakLp };
}

type StoredRankRow = RankBandPosition & Parameters<typeof storedPeakBand>[0] & { lastTrainedAt: Date | null };

/** The one way to read a stored rank: its current band on `at`. A row without a training date is
 *  shown as stored. */
export function bandOn(row: StoredRankRow, at: Date): RankBandPosition {
  const stored = { tier: row.tier, division: row.division, lp: row.lp };
  if (!row.lastTrainedAt) return stored;
  const { tier, division, lp } = decayedBand(stored, storedPeakBand(row), idleDays(row.lastTrainedAt, at));
  return { tier, division, lp };
}

export function latestOf(dates: Date[]): Date | null {
  return dates.reduce<Date | null>((latest, date) => (!latest || date > latest ? date : latest), null);
}

/** The training date of a row from before it was stored: the last training that its computation saw.
 *  A device clock that runs ahead can put every entry after it. */
export function trainingDateOf(row: { computedAt: Date }, entries: { at: Date }[]): Date | null {
  const dates = entries.map((e) => e.at);
  return latestOf(dates.filter((date) => date <= row.computedAt)) ?? latestOf(dates);
}

/**
 * What a recompute starts from. `newTraining` is true when the history holds a training after the one
 * the stored row accounts for. `previousCurrentBand` is the stored band as of that new training, so
 * that decay comes before any recovery gain.
 */
export function previousState(stored: (StoredRankRow & { computedAt: Date }) | undefined, entries: { at: Date }[]) {
  const lastTrainedAt = latestOf(entries.map((e) => e.at))!;
  if (!stored) return { lastTrainedAt, newTraining: false, previousCurrentBand: null };
  const since = stored.lastTrainedAt ?? trainingDateOf(stored, entries)!;
  return {
    lastTrainedAt,
    newTraining: lastTrainedAt > since,
    previousCurrentBand: bandOn({ ...stored, lastTrainedAt: since }, lastTrainedAt),
  };
}

/** `rebuilt`, unless the stored row is still below its own peak (a climb back from decay) and below
 *  `rebuilt`: history cannot tell how far that climb got, so the stored band stays. */
export function keepClimbBack(
  rebuilt: RankBandPosition,
  stored: (RankBandPosition & Parameters<typeof storedPeakBand>[0]) | undefined,
): RankBandPosition {
  const storedPeak = stored ? storedPeakBand(stored) : null;
  if (!stored || !storedPeak) return rebuilt;
  const climbing = position(stored) < position(storedPeak) && position(stored) < position(rebuilt);
  return climbing ? { tier: stored.tier, division: stored.division, lp: stored.lp } : rebuilt;
}

/**
 * Resolve + corroborate + ratchet + recover one metric's full history into this recompute's rank
 * result. The current band it returns holds no decay: it is the band at the last training, and
 * `bandOn` applies decay when it is read. See rankService.ts's `recomputeRankForExercise` for the
 * rationale behind each step.
 */
export function computeRankCore(params: {
  thresholds: StandardThreshold[];
  /** day key (e.g. UTC calendar day) -> that day's best resolved value */
  dailyBest: Map<string, number>;
  bestValue: number;
  /** Value carried into the peak snapshot's `e1rm` field. For running this is the same as
   *  `bestValue` (speed is both the ranking metric and the displayed peak metric); for strength
   *  this is the separate Epley e1RM estimate, since rank resolution uses the load-ratio/rep
   *  skill score while the peak/PR display uses e1RM: see rankService.ts's `value` vs `e1rm`. */
  peakMetricValue: number;
  bestDayKey: string;
  bestAchievedAtMs: number;
  storedPeak: PeakSnapshot | null;
  previousCurrentBand: RankBandPosition | null;
  peakEligible: boolean;
  plausibilityMultiplier: number;
  /** See `previousState`. */
  newTraining: boolean;
}): RankCoreResult {
  const {
    thresholds,
    dailyBest,
    bestValue,
    peakMetricValue,
    bestDayKey,
    bestAchievedAtMs,
    storedPeak,
    previousCurrentBand,
    peakEligible,
    plausibilityMultiplier,
    newTraining,
  } = params;

  const rank = resolveRank(bestValue, thresholds);

  // Corroboration: the candidate must have been reached (or bettered) on at least one OTHER day.
  const candidatePosition = position(rank);
  let isPeakCorroborated = false;
  // From the first threshold up, a lower value never resolves higher, so most days need no lookup.
  // The margin covers floating-point rounding at a band edge.
  const firstThreshold = Math.min(...thresholds.map((t) => t.threshold));
  const nearBest = bestValue * (1 - 1e-9);
  // A value below the first threshold shares the first band, so it can reach a candidate inside it.
  const firstBandEnd = position(resolveRank(firstThreshold, thresholds)) + 100;
  for (const [dayKey, dayBestValue] of dailyBest) {
    if (dayKey === bestDayKey) continue;
    if (dayBestValue < nearBest && (candidatePosition >= firstBandEnd || dayBestValue >= firstThreshold)) continue;
    const dayRank = resolveRank(dayBestValue, thresholds);
    if (position(dayRank) >= candidatePosition) {
      isPeakCorroborated = true;
      break;
    }
  }

  const peak = peakEligible
    ? ratchetPeak(
        { tier: rank.tier, division: rank.division, lp: rank.lp, e1rm: peakMetricValue },
        bestAchievedAtMs,
        storedPeak,
        isPeakCorroborated,
      )
    : storedPeak;

  // A genuine rank-up is the *peak* advancing, not the displayed current band changing.
  const rankedUp = peak != null && (!storedPeak || storedPeak.tier !== peak.tier || storedPeak.division !== peak.division);

  // Without a peak, the freshly resolved band is all there is.
  let currentBand: RankBandPosition = peak ?? { tier: rank.tier, division: rank.division, lp: rank.lp };
  const climbing = previousCurrentBand != null && storedPeak != null && position(previousCurrentBand) < position(storedPeak);
  if (peak && climbing) {
    if (newTraining) {
      const prevPos = position(previousCurrentBand);
      const rawGainPos = position(applySessionRecoveryGain(peak, previousCurrentBand));
      currentBand = positionToBand(prevPos + (rawGainPos - prevPos) * plausibilityMultiplier);
    } else {
      currentBand = previousCurrentBand;
    }
  }

  // The band can be the peak snapshot itself: keep only the band, which callers spread
  // into a row.
  const { tier, division, lp } = currentBand;
  return { rank, isPeakCorroborated, peak, rankedUp, currentBand: { tier, division, lp } };
}
