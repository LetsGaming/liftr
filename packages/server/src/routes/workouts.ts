import { z } from "zod";
import type { AppDb } from "../db.js";
import { NotFoundError } from "../lib/errors.js";
import { findWorkoutWithExercisesAndSets } from "../repositories/workoutRepository.js";
import { deleteWorkoutAndRecomputeRanks } from "../services/workoutService.js";
import type { ZodFastifyInstance } from "../types.js";

const workoutIdParams = z.object({ id: z.string() });
const okResponse = z.object({ ok: z.literal(true) });

export function registerWorkoutRoutes(app: ZodFastifyInstance, db: AppDb) {
  // GET /api/workouts/:id: full detail for the history detail view and share cards.
  app.get("/api/workouts/:id", { schema: { params: workoutIdParams } }, async (req) => {
    const workout = await findWorkoutWithExercisesAndSets(db, req.userId, req.params.id);
    if (!workout) throw new NotFoundError();
    // Collapse the joined `prs` rows (fetched only to detect existence) into a boolean per set,
    // matching the isPr flag FinishSequence.vue already shows for the live finish flow.
    return {
      ...workout,
      workoutExercises: workout.workoutExercises.map((we) => ({
        ...we,
        sets: we.sets.map(({ prs, ...set }) => ({ ...set, isPr: prs.length > 0 })),
      })),
    };
  });

  // DELETE /api/workouts/:id: see services/workoutService.ts for the cascade+recompute this triggers.
  app.delete(
    "/api/workouts/:id",
    { schema: { params: workoutIdParams, response: { 200: okResponse } } },
    async (req) => {
      await deleteWorkoutAndRecomputeRanks(db, req.userId, req.params.id);
      return { ok: true as const };
    },
  );
}
