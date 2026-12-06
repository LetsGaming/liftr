/**
 * Dates the rank rows that were stored before `lastTrainedAt` existed, so that they decay on read
 * like newer ones. Such a row already holds the decay of the day it was computed. A band with a peak
 * can stay as it is, because decay on read never goes below the peak's curve twice (`decayedBand`).
 * A band without a peak decays from itself, so that decay is taken out here. Only rows without a
 * date are touched, so running it again changes nothing. A row with no history to date it from gets
 * its compute day, so that it is not looked at again at every start. The whole run is one
 * transaction: a failure changes nothing and throws, and the caller logs that the next start tries
 * again.
 *
 * A row is dated by the sets that count toward the rank, as a rebuild does (`countedSets`).
 */
import type { LiftrDb } from "@liftr/db";
import { idleDays, undecayBand, type RankedActivityType } from "@liftr/shared";
import { findLastCountedSetAt, findRankRowsWithoutTrainingDate, setRankTraining } from "../repositories/rankRepository.js";
import { findRunRankRowsWithoutTrainingDate, setRunRankTraining } from "../repositories/runRankRepository.js";
import { runTargetSpeedFor, strengthTargetFor } from "./currentRankService.js";
import { storedPeakBand, trainingDateOf, type RankBandPosition } from "./rankAlgorithm.js";
import { loadBucket } from "./runRankService.js";

type LegacyRow = RankBandPosition & Parameters<typeof storedPeakBand>[0] & { computedAt: Date };

function undecayed(row: LegacyRow, lastTrainedAt: Date): RankBandPosition {
  const stored = { tier: row.tier, division: row.division, lp: row.lp };
  if (storedPeakBand(row)) return stored;
  const { tier, division, lp } = undecayBand(stored, idleDays(lastTrainedAt, row.computedAt));
  return { tier, division, lp };
}

export function backfillRankTrainingDates(db: LiftrDb): void {
  db.transaction(
    (tx) => {
      for (const row of findRankRowsWithoutTrainingDate(tx).sync()) {
        const lastTrainedAt =
          findLastCountedSetAt(tx, row.userId, row.exerciseId, row.computedAt) ??
          findLastCountedSetAt(tx, row.userId, row.exerciseId);
        if (!lastTrainedAt) {
          setRankTraining(tx, row.userId, row.exerciseId, {
            ...row,
            lastTrainedAt: row.computedAt,
          }).run();
          continue;
        }
        const band = undecayed(row, lastTrainedAt);
        setRankTraining(tx, row.userId, row.exerciseId, {
          ...band,
          ...strengthTargetFor(tx, row.userId, row, band),
          lastTrainedAt,
        }).run();
      }

      for (const row of findRunRankRowsWithoutTrainingDate(tx).sync()) {
        // `activityType` of a stored rank is always a ranked one.
        const activityType = row.activityType as RankedActivityType;
        const { runs } = loadBucket(tx, row.userId, row.category, activityType);
        const lastTrainedAt = trainingDateOf(row, runs);
        if (!lastTrainedAt) {
          setRunRankTraining(tx, row.userId, row.category, activityType, {
            ...row,
            lastTrainedAt: row.computedAt,
          }).run();
          continue;
        }
        const band = undecayed(row, lastTrainedAt);
        setRunRankTraining(tx, row.userId, row.category, activityType, {
          ...band,
          nextTargetSpeedMps: runTargetSpeedFor(tx, row.userId, { ...row, activityType }, band),
          lastTrainedAt,
        }).run();
      }
    },
    { behavior: "immediate" },
  );
}
