/**
 * `pnpm ingest --catalog`. Reads tools/catalog/curated.yaml, upserts muscles +
 * exercises + exercise_muscles. Idempotent: re-running with an unchanged file is a no-op;
 * re-running after editing curated.yaml updates existing rows rather than duplicating them.
 * Never deletes an exercise, and never writes to a custom (user-created) one.
 *
 * Equipment is resolved via resolveEquipment.ts before insert, so exercises don't need equipment
 * hand-mapped in code one at a time: curated.yaml's own `equipment:` wins when set, otherwise
 * it's auto-filled from free-exercise-db/wger by freeExerciseDbId / wgerId: see equipment/ for
 * the adapters and the normalization mapping into this app's closed 10-value vocabulary
 * (@liftr/shared's Equipment type).
 */
import { exerciseMuscles, exercises, muscles, type LiftrDb } from "@liftr/db";
import { and, eq, notInArray } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { deriveRequirements, mapWgerEquipmentToRequirements, type TieredRequirement } from "@liftr/shared";
import { catalogFileSchema, type CatalogEntry } from "./catalogSchema.js";
import { freeExerciseDbEquipmentSource } from "./equipment/freeExerciseDbSource.js";
import { logEquipmentResolutionSummary, resolveEquipmentForCatalog } from "./equipment/resolveEquipment.js";
import type { EquipmentSourceAdapter } from "./equipment/types.js";
import { fetchWgerFullEquipmentIndex, wgerEquipmentSource } from "./equipment/wgerSource.js";
import { MUSCLES } from "./muscles.js";

const DEFAULT_EQUIPMENT_SOURCES: EquipmentSourceAdapter[] = [freeExerciseDbEquipmentSource, wgerEquipmentSource];

export async function loadCatalog(path: string): Promise<CatalogEntry[]> {
  const raw = await readFile(path, "utf-8");
  const parsed = catalogFileSchema.parse(parseYaml(raw));
  return parsed.exercises;
}

function upsertMuscles(db: LiftrDb) {
  for (const m of MUSCLES) {
    db.insert(muscles)
      .values({ slug: m.slug, svgRegionKey: m.svgRegionKey })
      .onConflictDoUpdate({ target: muscles.slug, set: { svgRegionKey: m.svgRegionKey } })
      .run();
  }
}

/** Deleting a muscle cascades onto exercise_muscles, so one that any exercise still uses stays. */
function pruneMuscles(db: LiftrDb) {
  const used = db.select({ id: exerciseMuscles.muscleId }).from(exerciseMuscles);
  const currentSlugs = MUSCLES.map((m) => m.slug);
  const pruned = db
    .delete(muscles)
    .where(and(notInArray(muscles.slug, currentSlugs), notInArray(muscles.id, used)))
    .returning()
    .all();
  if (pruned.length > 0) {
    console.log(`muscles: pruned ${pruned.length} no-longer-seeded (${pruned.map((p) => p.slug).join(", ")})`);
  }
  console.log(`muscles: upserted ${MUSCLES.length}`);
}

export function ingestMuscles(db: LiftrDb) {
  upsertMuscles(db);
  pruneMuscles(db);
}

/**
 * Sources the best available public equipment data per exercise, instead of hand-auditing it
 * one exercise at a time. wger tags each exercise with its full equipment list (not just one
 * priority-collapsed value): this is the join, by wgerId (populated once via matchWgerIds.ts).
 * Degrades to an empty map on failure (offline, wger down,
 * rate-limited), same "don't abort the whole ingest over one flaky upstream" rule
 * resolveEquipmentForCatalog already follows: every entry just falls back to deriveRequirements.
 */
async function fetchWgerFullEquipmentIndexSafely(): Promise<Map<string, string[]> | null> {
  try {
    return await fetchWgerFullEquipmentIndex();
  } catch (err) {
    console.warn(`  ! wger full-equipment source unavailable, skipping: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/**
 * Picks the best available source for one entry's tiered requirement list, in order:
 *   1. curated.yaml's `requiresEquipment` override: always wins, always "required" tier (every
 *      hand-authored override so far exists to fix a hard "can't do this without it" gap).
 *   2. wger's real per-exercise equipment tags, if `wgerId` is joined *and* wger's own tags
 *      actually include this entry's hand-set primary `equipment`: that agreement check is a
 *      cheap sanity guard against a wrong wgerId match (matchWgerIds.ts's fuzzy name matching
 *      isn't perfect) quietly poisoning requiredEquipment with an unrelated exercise's gear.
 *   3. deriveRequirements()'s slug/pattern rules: the original fallback, unchanged.
 */
function buildRequiredEquipment(
  entry: CatalogEntry,
  resolvedEquipment: string | null,
  wgerFullIndex: Map<string, string[]>,
): { requirements: TieredRequirement[]; source: "override" | "wger" | "rules" } {
  if (entry.requiresEquipment) {
    const requirements: TieredRequirement[] = entry.requiresEquipment.map((item) => ({ item: item as TieredRequirement["item"], tier: "required" }));
    return { requirements, source: "override" };
  }

  if (entry.wgerId != null) {
    const wgerNames = wgerFullIndex.get(String(entry.wgerId));
    if (wgerNames) {
      const wgerRequirements = mapWgerEquipmentToRequirements(wgerNames);
      const agreesWithHandSetEquipment =
        resolvedEquipment == null || wgerRequirements.some((r) => r.tier === "required" && r.item === resolvedEquipment);
      if (agreesWithHandSetEquipment && wgerRequirements.length > 0) return { requirements: wgerRequirements, source: "wger" };
    }
  }

  return {
    requirements: deriveRequirements({ slug: entry.slug, equipment: resolvedEquipment, movementPattern: entry.movementPattern }),
    source: "rules",
  };
}

export function toExerciseValues(entry: CatalogEntry, equipment: string | null, requirements: TieredRequirement[]) {
  return {
    slug: entry.slug,
    // No `name` set for catalog exercises: the client resolves their display name via i18n,
    // keyed on `slug` (packages/client/src/composables/useExerciseName.ts). `name` is populated
    // only for custom (user-created) exercises, which have no i18n entry of their own.
    equipment,
    requiredEquipment: JSON.stringify(requirements),
    movementPattern: entry.movementPattern,
    isBodyweight: entry.isBodyweight,
    isCustom: false,
    howToKey: `exercise.${entry.slug}.howto`,
    bodyweightLeverage: entry.bodyweightLeverage,
  };
}

export interface ResolvedCatalog {
  equipmentBySlug: Map<string, string | null>;
  /** Null when wger could not be reached. */
  wgerIndex: Map<string, string[]> | null;
}

/** The network half of the catalog ingest, separate so that no transaction stays open during it. */
export async function resolveCatalog(
  entries: CatalogEntry[],
  equipmentSources: EquipmentSourceAdapter[] = DEFAULT_EQUIPMENT_SOURCES,
): Promise<ResolvedCatalog> {
  const { equipmentBySlug, summary } = await resolveEquipmentForCatalog(entries, equipmentSources);
  logEquipmentResolutionSummary(summary);
  return { equipmentBySlug, wgerIndex: await fetchWgerFullEquipmentIndexSafely() };
}

/** Upserts muscles, exercises and muscle tags. The caller provides the transaction. */
export function writeCatalog(db: LiftrDb, entries: CatalogEntry[], { equipmentBySlug, wgerIndex }: ResolvedCatalog) {
  upsertMuscles(db);

  const current = new Set(MUSCLES.map((m) => m.slug));
  const muscleBySlug = new Map(
    db.select().from(muscles).all().filter((m) => current.has(m.slug)).map((m) => [m.slug, m.id]),
  );
  const existingBySlug = new Map(db.select().from(exercises).all().map((e) => [e.slug, e]));

  let wgerSourced = 0;
  let created = 0;
  let updated = 0;

  for (const entry of entries) {
    const existing = existingBySlug.get(entry.slug);
    if (existing?.isCustom) {
      console.warn(`  ! "${entry.slug}" is a custom exercise on this server: catalog entry skipped`);
      continue;
    }

    const equipment = equipmentBySlug.get(entry.slug) ?? existing?.equipment ?? null;
    const { requirements, source } = buildRequiredEquipment(entry, equipment, wgerIndex ?? new Map());
    if (source === "wger") wgerSourced++;
    const values = toExerciseValues(entry, equipment, requirements);

    // The rule-based fallback must not replace what wger said earlier just because it is down now.
    const keepRequirements =
      wgerIndex === null &&
      source === "rules" &&
      entry.wgerId != null &&
      existing?.equipment === equipment &&
      existing.movementPattern === entry.movementPattern;
    if (keepRequirements) values.requiredEquipment = existing.requiredEquipment;

    let exerciseId: string;
    if (existing) {
      db.update(exercises).set(values).where(eq(exercises.id, existing.id)).run();
      exerciseId = existing.id;
      updated++;
    } else {
      exerciseId = db.insert(exercises).values(values).returning().get().id;
      created++;
    }

    // replace muscle tags wholesale for this exercise: simpler and safe to re-run
    db.delete(exerciseMuscles).where(eq(exerciseMuscles.exerciseId, exerciseId)).run();
    const tagRows = [
      ...entry.primaryMuscles.map((slug) => ({ slug, role: "primary" as const })),
      ...entry.secondaryMuscles.map((slug) => ({ slug, role: "secondary" as const })),
    ]
      .map(({ slug, role }) => {
        const muscleId = muscleBySlug.get(slug);
        if (!muscleId) {
          console.warn(`  ! unknown muscle "${slug}" on exercise "${entry.slug}": skipped`);
          return null;
        }
        return { exerciseId, muscleId, role };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    if (tagRows.length > 0) {
      db.insert(exerciseMuscles).values(tagRows).run();
    }
  }

  // After the tags are rewritten, so that only muscles without any use go.
  pruneMuscles(db);

  console.log(`exercises: ${created} created, ${updated} updated (${entries.length} total in catalog)`);
  console.log(`requiredEquipment: ${wgerSourced} sourced from wger's real tags`);
}

export async function ingestCatalog(db: LiftrDb, catalogPath: string, equipmentSources?: EquipmentSourceAdapter[]) {
  const entries = await loadCatalog(catalogPath);
  const resolved = await resolveCatalog(entries, equipmentSources);
  db.$client.transaction(() => writeCatalog(db, entries, resolved)).immediate();
}
