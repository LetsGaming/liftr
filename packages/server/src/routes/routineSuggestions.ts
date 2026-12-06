import { z } from "zod";
import type { LiftrDb } from "@liftr/db";
import { CUSTOM_EXERCISE_LIMITS } from "@liftr/shared";
import { recommendForChosenExercises, suggestExercisesForMuscles } from "../services/routineSuggestionService.js";
import type { ZodFastifyInstance } from "../types.js";

const suggestInput = z.object({
  muscleSlugs: z
    .array(z.string().max(CUSTOM_EXERCISE_LIMITS.muscleSlugMax))
    .min(1)
    .max(CUSTOM_EXERCISE_LIMITS.muscleSlugsMax)
    .transform((list) => [...new Set(list)]),
  /** How many exercises to suggest per requested muscle group before de-duping overlaps. */
  exercisesPerMuscle: z.number().int().min(1).max(5).default(2),
  ownedEquipment: z.array(z.string()).optional(),
  experienceLevel: z.enum(["beginner", "intermediate", "advanced"]).optional(),
});

const recommendInput = z.object({
  exerciseIds: z.array(z.string()).min(1),
  experienceLevel: z.enum(["beginner", "intermediate", "advanced"]).optional(),
});

/** See services/routineSuggestionService.ts for the actual candidate-selection/recommendation
 *  logic: this route is just: validate, call the service, shape the response. */
export function registerRoutineSuggestionRoutes(app: ZodFastifyInstance, db: LiftrDb) {
  app.post("/api/routines/suggest", { schema: { body: suggestInput } }, async (req) => {
    const exercises = await suggestExercisesForMuscles(db, req.userId, req.body);
    return { exercises };
  });

  // POST /api/routines/recommend: sets/reps/weight for exercises the user already picked
  // (manual routine-wizard selection, Quick Start), reusing the same recommendation engine as
  // the muscle-group suggester above so both paths get experience-aware sets/reps/weight instead
  // of a hardcoded default.
  app.post("/api/routines/recommend", { schema: { body: recommendInput } }, async (req) => {
    const exercises = await recommendForChosenExercises(db, req.userId, req.body.exerciseIds, req.body.experienceLevel);
    return { exercises };
  });
}
