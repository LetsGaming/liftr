import type { LiftrDb } from "@liftr/db";
import { findAllMuscles, findMuscleLastTrained } from "../repositories/muscleRepository.js";

export interface MuscleLastTrained {
  slug: string;
  lastTrainedAt: string | null; // ISO, or null if never trained
  wasPrimary: boolean; // role of the involvement that produced lastTrainedAt
}

/**
 * One row per muscle: the most recent set that touched it and whether that involvement was
 * primary or secondary. A muscle trained as both primary (recently) and secondary (more
 * recently still) reports whichever happened last: "last trained" is about recency, the
 * primary/secondary distinction only affects how fast @liftr/shared considers it to recover.
 * The database does the "most recent per muscle" reduction (GROUP BY, max), so no per-set rows
 * are held in memory.
 */
export async function computeMuscleLastTrained(db: LiftrDb, userId: string): Promise<MuscleLastTrained[]> {
  const [allMuscles, rows] = await Promise.all([findAllMuscles(db), findMuscleLastTrained(db, userId)]);

  const latest = new Map(rows.map((r) => [r.muscleSlug, r]));

  return allMuscles.map((m) => {
    const found = latest.get(m.slug);
    return {
      slug: m.slug,
      lastTrainedAt: found ? new Date(found.lastLoggedAtMs).toISOString() : null,
      wasPrimary: found ? found.role === "primary" : true,
    };
  });
}
