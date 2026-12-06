import { deriveRequirements } from "@liftr/shared";
import { exerciseMuscles, exercises, muscles, type LiftrDb } from "@liftr/db";
import { and, count, eq, inArray } from "drizzle-orm";

export function findAllExercisesWithMuscles(db: LiftrDb) {
  return db.query.exercises.findMany({
    with: { exerciseMuscles: { with: { muscle: true } } },
  });
}

export function findExerciseBySlug(db: LiftrDb, slug: string) {
  return db.query.exercises.findFirst({ where: eq(exercises.slug, slug), columns: { id: true } });
}

export function findExerciseWithMusclesById(db: LiftrDb, id: string) {
  return db.query.exercises.findFirst({
    where: eq(exercises.id, id),
    with: { exerciseMuscles: { with: { muscle: true } } },
  });
}

export async function countCustomExercisesByUser(db: LiftrDb, userId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(exercises)
    .where(and(eq(exercises.isCustom, true), eq(exercises.createdByUserId, userId)));
  return row?.n ?? 0;
}

export async function findUnknownMuscleSlugs(db: LiftrDb, slugs: string[]): Promise<string[]> {
  if (slugs.length === 0) return [];
  const known = await db.select({ slug: muscles.slug }).from(muscles).where(inArray(muscles.slug, slugs));
  const knownSet = new Set(known.map((m) => m.slug));
  return slugs.filter((s) => !knownSet.has(s));
}

export interface CustomExerciseInput {
  slug: string;
  name: string;
  equipment?: string;
  movementPattern: string;
  isBodyweight: boolean;
  /** Optional at creation time (a custom exercise with none is still valid, just invisible to
   *  muscle-filtered browse/suggest until edited): unknown slugs are silently dropped rather
   *  than failing the whole insert, same tolerant-degrade posture as this file's equipment
   *  parsing elsewhere in the codebase. */
  muscleSlugs?: { slug: string; role: "primary" | "secondary" }[];
}

export async function insertCustomExercise(db: LiftrDb, userId: string, input: CustomExerciseInput) {
  const { muscleSlugs, ...exerciseFields } = input;
  const requiredEquipment = deriveRequirements({
    slug: exerciseFields.slug,
    equipment: exerciseFields.equipment ?? null,
    movementPattern: exerciseFields.movementPattern,
  });
  const [row] = await db
    .insert(exercises)
    .values({ ...exerciseFields, isCustom: true, createdByUserId: userId, requiredEquipment: JSON.stringify(requiredEquipment) })
    .returning();

  if (muscleSlugs && muscleSlugs.length > 0) {
    const knownMuscles = await db.query.muscles.findMany({
      where: inArray(
        muscles.slug,
        muscleSlugs.map((m) => m.slug),
      ),
    });
    const muscleIdBySlug = new Map(knownMuscles.map((m) => [m.slug, m.id]));
    const rowsToInsert = muscleSlugs
      .filter((m) => muscleIdBySlug.has(m.slug))
      .map((m) => ({ exerciseId: row!.id, muscleId: muscleIdBySlug.get(m.slug)!, role: m.role }));
    if (rowsToInsert.length > 0) {
      await db.insert(exerciseMuscles).values(rowsToInsert);
    }
  }

  return row!;
}
