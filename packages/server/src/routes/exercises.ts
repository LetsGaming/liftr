import { CUSTOM_EXERCISE_LIMITS, EXERCISE_SLUG_PATTERN, type TieredRequirement } from "@liftr/shared";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AppDb } from "../db.js";
import {
  countCustomExercisesByUser,
  findAllExercisesWithMuscles,
  findExerciseBySlug,
  findExerciseWithMusclesById,
  findUnknownMuscleSlugs,
  insertCustomExercise,
} from "../repositories/exerciseRepository.js";
import { userRateLimit } from "../lib/rateLimit.js";
import type { ZodFastifyInstance } from "../types.js";

const tieredRequirementResponse = z.object({
  item: z.string(),
  tier: z.enum(["required", "recommended", "optional"]),
});

const exerciseResponse = z.object({
  id: z.string(),
  slug: z.string(),
  /** Literal display name, set for custom (user-created) exercises. Null for catalog exercises,
   *  which resolve their name client-side via i18n keyed on `slug` (see the client's
   *  useExerciseName.ts). */
  name: z.string().nullable(),
  equipment: z.string().nullable(),
  requiredEquipment: z.array(tieredRequirementResponse),
  movementPattern: z.string(),
  isBodyweight: z.boolean(),
  isCustom: z.boolean(),
  demoStartImage: z.string().nullable(),
  demoEndImage: z.string().nullable(),
  howToKey: z.string().nullable(),
  hasImage: z.boolean(),
  muscles: z.array(z.object({ slug: z.string(), role: z.enum(["primary", "secondary"]) })),
});

const customExerciseSchema = z.object({
  // Constrained to the same slug shape every catalog entry already follows: closes a
  // path-traversal-shaped gap, since `slug` is later joined into a filesystem path unmodified
  // (`hasImage` below): a `../` sequence with no format check would probe outside `imagesRoot`.
  slug: z.string().max(CUSTOM_EXERCISE_LIMITS.slugMax).regex(EXERCISE_SLUG_PATTERN, "slug must be lowercase, alphanumeric, hyphen-separated"),
  name: z.string().min(1).max(CUSTOM_EXERCISE_LIMITS.nameMax),
  equipment: z.string().max(CUSTOM_EXERCISE_LIMITS.equipmentMax).optional(),
  movementPattern: z.string().min(1).max(CUSTOM_EXERCISE_LIMITS.movementPatternMax),
  isBodyweight: z.boolean().default(false),
  muscleSlugs: z
    .array(z.object({ slug: z.string().max(CUSTOM_EXERCISE_LIMITS.muscleSlugMax), role: z.enum(["primary", "secondary"]) }))
    .max(CUSTOM_EXERCISE_LIMITS.muscleSlugsMax)
    .transform((list) => list.filter((m, i) => list.findIndex((o) => o.slug === m.slug) === i))
    .optional(),
});

/**
 * `imagesRoot` (already resolved once in app.ts) lets this route tell the client up front
 * whether an exercise's demo photo actually exists; without it, image 404s for catalog slugs
 * with no mirrored photo (documented in ExerciseThumb.vue: no open-licensed source exists for
 * them) were spamming the console, because the client had no way to know except by attempting
 * the request and catching the failure. `demoStartImage`/`demoEndImage` are separate,
 * still-unused DB columns (ingest never writes them), not repurposed here since fixing that
 * would mean also changing ingestImages.ts's write path; a live existsSync check against the
 * already-mirrored files is simpler and can't drift from what's actually on disk.
 */
export function registerExerciseRoutes(app: ZodFastifyInstance, db: AppDb, imagesRoot: string) {
  const toResponse = (ex: Awaited<ReturnType<typeof findAllExercisesWithMuscles>>[number]) => ({
    id: ex.id,
    slug: ex.slug,
    name: ex.name,
    equipment: ex.equipment,
    requiredEquipment: JSON.parse(ex.requiredEquipment) as TieredRequirement[],
    movementPattern: ex.movementPattern,
    isBodyweight: ex.isBodyweight,
    isCustom: ex.isCustom,
    demoStartImage: ex.demoStartImage,
    demoEndImage: ex.demoEndImage,
    howToKey: ex.howToKey,
    hasImage: existsSync(path.join(imagesRoot, ex.slug, "start.jpg")),
    muscles: ex.exerciseMuscles.map((em) => ({ slug: em.muscle.slug, role: em.role })),
  });

  // GET /api/exercises: full catalog + muscle tags, plus the custom exercises.
  app.get("/api/exercises", { schema: { response: { 200: z.array(exerciseResponse) } } }, async () => {
    const rows = await findAllExercisesWithMuscles(db);
    return rows.map(toResponse);
  });

  // POST /api/exercises: custom user-added exercise, for catalog extensibility. A custom
  // exercise is a shared addition: every user of the server sees it in the list (docs/SECURITY.md).
  app.post(
    "/api/exercises",
    {
      config: userRateLimit(CUSTOM_EXERCISE_LIMITS.createsPerHour, "1 hour"),
      schema: { body: customExerciseSchema, response: { 201: exerciseResponse, 400: z.object({ error: z.string() }), 409: z.object({ error: z.string() }) } },
    },
    async (req, reply) => {
      const unknown = await findUnknownMuscleSlugs(db, (req.body.muscleSlugs ?? []).map((m) => m.slug));
      if (unknown.length > 0) return reply.code(400).send({ error: "unknown_muscle" });
      if ((await countCustomExercisesByUser(db, req.userId)) >= CUSTOM_EXERCISE_LIMITS.perUserMax) {
        return reply.code(409).send({ error: "custom_exercise_limit" });
      }
      // `exercises.slug` is unique across the catalog and all users, so this also covers a slug
      // that a catalog exercise already holds.
      if (await findExerciseBySlug(db, req.body.slug)) return reply.code(409).send({ error: "exercise_exists" });
      const created = await insertCustomExercise(db, req.userId, req.body);
      const row = await findExerciseWithMusclesById(db, created.id);
      reply.code(201);
      return toResponse(row!);
    },
  );
}
