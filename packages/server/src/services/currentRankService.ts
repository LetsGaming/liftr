/**
 * The read side of the stored ranks: each row's current band as of now, with the next target that
 * belongs to that band. A stored row holds no decay, so every response that shows a band goes
 * through `bandOn`.
 */
import type { LiftrDb } from "@liftr/db";
import { loadForReps, nextTargetAtOrdinal, ordinal, type RankBucket, type RankedActivityType } from "@liftr/shared";
import type { DbClient } from "../repositories/dbClient.js";
import { findAllRanksWithExercise, findStandardsForExercise } from "../repositories/rankRepository.js";
import { findAllRunRanks, findRunStandardsForBucket } from "../repositories/runRankRepository.js";
import { bandOn, type RankBandPosition } from "./rankAlgorithm.js";
import { getCurrentBodyweightKg, getUserSex } from "./rankService.js";

/** For a stored top-band row, which has no target to take the rep count from. */
const FALLBACK_TARGET_REPS = 5;

interface StrengthTarget {
  nextTargetWeightKg: number | null;
  nextTargetReps: number | null;
}

type StoredBand = Pick<RankBandPosition, "tier" | "division">;

const sameDivision = (a: StoredBand, b: StoredBand) => ordinal(a.tier, a.division) === ordinal(b.tier, b.division);

/** The stored target while the band is in the stored division, else the target of `band` at the same
 *  rep count. */
export function strengthTargetFor(
  db: DbClient,
  userId: string,
  row: StoredBand & StrengthTarget & { exerciseId: string },
  band: RankBandPosition,
): StrengthTarget {
  const stored = { nextTargetWeightKg: row.nextTargetWeightKg, nextTargetReps: row.nextTargetReps };
  if (sameDivision(row, band)) return stored;
  const thresholds = findStandardsForExercise(db, row.exerciseId, getUserSex(db, userId)).sync();
  if (thresholds.length === 0) return stored;

  const next = nextTargetAtOrdinal(thresholds, ordinal(band.tier, band.division));
  if (!next) return { nextTargetWeightKg: null, nextTargetReps: null };
  if (thresholds[0]!.metric === "reps") return { nextTargetWeightKg: null, nextTargetReps: next.threshold };
  const reps = row.nextTargetReps ?? FALLBACK_TARGET_REPS;
  return { nextTargetWeightKg: loadForReps(next.threshold, getCurrentBodyweightKg(db, userId), reps), nextTargetReps: reps };
}

/** The run analog of `strengthTargetFor`. */
export function runTargetSpeedFor(
  db: DbClient,
  userId: string,
  row: StoredBand & { activityType: RankedActivityType; category: RankBucket; nextTargetSpeedMps: number | null },
  band: RankBandPosition,
): number | null {
  if (sameDivision(row, band)) return row.nextTargetSpeedMps;
  const sex = getUserSex(db, userId);
  const thresholds = findRunStandardsForBucket(db, row.category, row.activityType)
    .sync()
    .filter((t) => t.sex === sex);
  if (thresholds.length === 0) return row.nextTargetSpeedMps;
  return nextTargetAtOrdinal(thresholds, ordinal(band.tier, band.division))?.threshold ?? null;
}

export async function getCurrentRanks(db: LiftrDb, userId: string) {
  const rows = await findAllRanksWithExercise(db, userId);
  const now = new Date();
  return rows.map((row) => {
    const band = bandOn(row, now);
    return { ...row, ...band, ...strengthTargetFor(db, userId, row, band) };
  });
}

export async function getCurrentRunRanks(db: LiftrDb, userId: string, activityType: RankedActivityType) {
  const rows = await findAllRunRanks(db, userId, activityType);
  const now = new Date();
  return rows.map((row) => {
    const band = bandOn(row, now);
    return { ...row, ...band, nextTargetSpeedMps: runTargetSpeedFor(db, userId, row, band) };
  });
}
