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
  computeCurrentBand,
  applySessionRecoveryGain,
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

function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

function addToDailyBest(dailyBest: Map<string, number>, entry: ScoredEntry): void {
  const day = utcDay(entry.at);
  const previous = dailyBest.get(day);
  if (previous == null || entry.value > previous) dailyBest.set(day, entry.value);
}

/**
 * The best entry and the per-day bests that rank and peak are resolved from, plus the best entry
 * that may become a PR. Entries below the peak floor count only when there is nothing else, so that
 * a first flagged session still shows a current rank. It gets no peak then.
 */
export function summarizeHistory<T extends ScoredEntry>(entries: T[]) {
  const eligible = entries.filter((e) => e.multiplier >= PEAK_ELIGIBILITY_FLOOR);
  const peakEligible = eligible.length > 0;
  let best: T | null = null;
  let recordBest: T | null = null;
  const dailyBest = new Map<string, number>();
  for (const entry of peakEligible ? eligible : entries) {
    best = stronger(best, entry);
    addToDailyBest(dailyBest, entry);
  }
  for (const entry of entries) {
    if (entry.multiplier >= PR_ELIGIBILITY_FLOOR) recordBest = stronger(recordBest, entry);
  }
  return best ? { best, bestDayKey: utcDay(best.at), dailyBest, peakEligible, recordBest } : null;
}

/**
 * Replays history one session at a time and returns the peak, the rank-ups and the records that it
 * supports. Nothing stored is read, so an unsupported peak cannot survive. `step(n)` describes the
 * finish of the n-th session: all entries up to it, scored as that finish scored them (one
 * bodyweight for the whole history, or equal lifts on different days would not corroborate each
 * other), and that session's multiplier, which gates what its finish may change.
 */
export function replayHistory<T extends ScoredEntry>(
  sessionCount: number,
  step: (count: number) => { entries: T[]; multiplier: number },
  thresholds: StandardThreshold[],
) {
  let recordMetric = -Infinity;
  let peak: PeakSnapshot | null = null;
  const rankUps: { entry: T; tier: Tier; division: number }[] = [];
  const records: T[] = [];

  for (let count = 1; count <= sessionCount; count++) {
    const { entries, multiplier } = step(count);
    const history = summarizeHistory(entries);
    if (!history) continue;
    const { best, bestDayKey, dailyBest, peakEligible, recordBest } = history;
    const result = computeRankCore({
      thresholds,
      dailyBest,
      bestValue: best.value,
      peakMetricValue: best.metric,
      bestDayKey,
      bestAchievedAtMs: best.at.getTime(),
      storedPeak: peak,
      previousCurrentBand: null,
      peakEligible: peakEligible && multiplier >= PEAK_ELIGIBILITY_FLOOR,
      plausibilityMultiplier: 1,
      daysSinceLastTrained: 0,
    });
    if (result.rankedUp && result.peak) {
      rankUps.push({ entry: best, tier: result.peak.tier, division: result.peak.division });
    }
    peak = result.peak;
    if (multiplier >= PR_ELIGIBILITY_FLOOR && recordBest && recordBest.metric > recordMetric) {
      recordMetric = recordBest.metric;
      records.push(recordBest);
    }
  }
  return { peak, rankUps, records };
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

/**
 * Resolve + corroborate + ratchet + decay/recover one metric's full history into this recompute's
 * rank result. See rankService.ts's `recomputeRankForExercise` for the full rationale behind each
 * step (corroboration, peak-eligibility floor, decay-backlog-gated recovery gain): this function
 * only contains the mechanics, not the "why", to avoid duplicating that documentation.
 */
/** `rebuilt`, unless the stored row is still below its own peak (a climb back from decay) and below
 *  `rebuilt`: history cannot tell how far that climb got, so the stored band stays. */
export function keepClimbBack(
  rebuilt: RankBandPosition,
  stored: (RankBandPosition & { peakTier: Tier | null; peakDivision: number | null; peakLp: number | null }) | undefined,
): RankBandPosition {
  if (stored?.peakTier == null || stored.peakDivision == null || stored.peakLp == null) return rebuilt;
  const storedPeak = { tier: stored.peakTier, division: stored.peakDivision, lp: stored.peakLp };
  const climbing = position(stored) < position(storedPeak) && position(stored) < position(rebuilt);
  return climbing ? { tier: stored.tier, division: stored.division, lp: stored.lp } : rebuilt;
}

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
  daysSinceLastTrained: number;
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
    daysSinceLastTrained,
  } = params;

  const rank = resolveRank(bestValue, thresholds);

  // Corroboration: the candidate must have been reached (or bettered) on at least one OTHER day.
  const candidatePosition = position(rank);
  let isPeakCorroborated = false;
  for (const [dayKey, dayBestValue] of dailyBest) {
    if (dayKey === bestDayKey) continue;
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

  let currentBand: RankBandPosition;
  if (peak == null) {
    // No corroborated peak: the freshly-resolved band is all we have, but it must still age:
    // otherwise a single uncorroborated outlier would display forever, since decay elsewhere
    // in this function runs off `peak`. Treat the resolved band as its own decay origin.
    currentBand = computeCurrentBand({ tier: rank.tier, division: rank.division, lp: rank.lp }, daysSinceLastTrained);
  } else {
    const passivelyDecayedBand = computeCurrentBand(peak, daysSinceLastTrained);

    const storedPeakPos = storedPeak ? position(storedPeak) : null;
    const hadDecayBacklog =
      previousCurrentBand != null && storedPeakPos != null && position(previousCurrentBand) < storedPeakPos;

    if (hadDecayBacklog && previousCurrentBand && daysSinceLastTrained === 0) {
      const rawGainBand = applySessionRecoveryGain(peak, previousCurrentBand);
      const prevPos = position(previousCurrentBand);
      const rawGainPos = position(rawGainBand);
      const scaledPos = prevPos + (rawGainPos - prevPos) * plausibilityMultiplier;
      currentBand = positionToBand(scaledPos);
    } else {
      currentBand = passivelyDecayedBand;
    }
  }

  // The decay helpers can return the peak snapshot itself: keep only the band, which callers spread
  // into a row.
  const { tier, division, lp } = currentBand;
  return { rank, isPeakCorroborated, peak, rankedUp, currentBand: { tier, division, lp } };
}
