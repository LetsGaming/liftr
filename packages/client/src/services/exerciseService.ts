/** All `/api/exercises*` HTTP calls. Stores and composables call these functions, never `api.*`
 *  directly (see vue.md: external communication is routed through a dedicated service module). */
import type { TieredRequirement } from "@liftr/shared";
import { api } from "../lib/api";
import { getWithCopy } from "../lib/offlineCopy";

export interface CatalogExercise {
  id: string;
  slug: string;
  /** Literal display name: set for custom exercises, null for catalog exercises (which resolve
   *  their name via i18n on `slug` instead; see useExerciseName.ts). */
  name: string | null;
  equipment: string | null;
  /** Full physical requirement list (@liftr/shared's TieredRequirement[]): e.g. bench-press:
   *  barbell/plates/bench all "required", distinct from `equipment` above (just the icon-driving
   *  item). Only `required`-tier misses block an exercise; `recommended`/`optional` are hints. */
  requiredEquipment: TieredRequirement[];
  movementPattern: string;
  isBodyweight: boolean;
  isCustom: boolean;
  demoStartImage: string | null;
  demoEndImage: string | null;
  howToKey: string | null;
  /** Lets ExerciseThumb.vue/ExerciseDemo.vue skip requesting a demo photo that doesn't exist
   *  (~11 catalog slugs have none) instead of letting the browser request and fail it. Absent on
   *  a stale localStorage-cached catalog from before this field existed; call sites treat
   *  "unknown" the same as "assume it exists" until the next /api/exercises fetch refreshes the
   *  cache. */
  hasImage: boolean;
  muscles: { slug: string; role: "primary" | "secondary" }[];
}

export function getExercises(): Promise<CatalogExercise[]> {
  return api.get<CatalogExercise[]>("/api/exercises");
}

export interface ExerciseHistorySet {
  setIndex: number;
  weightKg: number | null;
  reps: number;
  loggedAt: string;
  isWarmup: boolean;
}

export async function getExerciseHistory(exerciseId: string): Promise<ExerciseHistorySet[]> {
  const { sets } = await getWithCopy<{ sets: ExerciseHistorySet[] }>(`/api/exercises/${exerciseId}/history`);
  return sets;
}

export interface CreateExerciseInput {
  slug: string;
  name: string;
  equipment?: string;
  movementPattern: string;
  isBodyweight: boolean;
  muscleSlugs?: { slug: string; role: "primary" | "secondary" }[];
}

/** POST /api/exercises: custom user-added exercise. The server returns the same shape as a
 *  `GET /api/exercises` list item (`CatalogExercise`); this caller only needs `id` and `slug`. */
export function createExercise(input: CreateExerciseInput): Promise<CatalogExercise> {
  return api.post<CatalogExercise>("/api/exercises", input);
}
