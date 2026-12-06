import type { LiftrDb } from "@liftr/db";
import { NotFoundError } from "../lib/errors.js";
import { deleteWorkout, findTouchedExerciseIds, findWorkoutById } from "../repositories/workoutRepository.js";
import { rebuildExerciseInTransaction } from "./rankService.js";

/**
 * DELETE /api/workouts/:id. The FK cascade removes the workout's sets, and with them their XP and
 * the workout's own frozen bonuses, because XP is summed from what exists. Ranks, rank events and
 * PRs are stored, so every exercise that the workout counted for is rebuilt, in the same
 * transaction as the delete. Frozen bonuses of other workouts stay.
 */
export async function deleteWorkoutAndRecomputeRanks(db: LiftrDb, userId: string, id: string): Promise<void> {
  db.transaction(
    (tx) => {
      if (!findWorkoutById(tx, userId, id).sync()) throw new NotFoundError();
      const touched = findTouchedExerciseIds(tx, userId, id).all();

      deleteWorkout(tx, userId, id).run();

      for (const { exerciseId } of touched) rebuildExerciseInTransaction(tx, userId, exerciseId);
    },
    { behavior: "immediate" },
  );
}
