/**
 * Exercise catalog. The result stays in memory for the session and in localStorage, which is the
 * offline copy: the workout screen renders from it before the first fetch resolves.
 */
import { defineStore } from "pinia";
import { getExercises, type CatalogExercise } from "../services/exerciseService";

export type { CatalogExercise };

// v2: requiredEquipment moved from a flat string[] to TieredRequirement[] ({item, tier}): a
// stale v1 cache entry has plain strings there, and missingByTier() destructuring {item, tier}
// off a string crashes (`result[undefined].push`: TypeError) before the fresh fetch below ever
// gets a chance to overwrite it. Bumping invalidates any pre-existing cached shape instead of
// requiring every reader to defensively handle a schema this store itself controls.
const CACHE_KEY = "liftr.catalog.v2";

/** Lightweight structural guard for the localStorage cache: this is exactly the kind of
 *  v1-vs-v2 shape drift documented above (requiredEquipment as string[] instead of
 *  {item,tier}[]), so check each entry's requiredEquipment shape too, not just that it parsed. A
 *  cache entry that fails this is treated the same as "no cache" rather than crashed into state. */
function isCatalogExercise(value: unknown): value is CatalogExercise {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.slug === "string" &&
    Array.isArray(v.requiredEquipment) &&
    v.requiredEquipment.every((r) => r && typeof r === "object" && "item" in r && "tier" in r)
  );
}

function isCatalogExerciseArray(value: unknown): value is CatalogExercise[] {
  return Array.isArray(value) && value.every(isCatalogExercise);
}

export const useCatalogStore = defineStore("catalog", {
  state: () => ({
    exercises: [] as CatalogExercise[],
    loaded: false,
  }),
  getters: {
    byId: (state) => (id: string) => state.exercises.find((e) => e.id === id),
    bySlug: (state) => (slug: string) => state.exercises.find((e) => e.slug === slug),
  },
  actions: {
    /** Shows the stored catalog at once, and does not make the caller wait for the server then. */
    async load() {
      const cached = localStorage.getItem(CACHE_KEY);
      if (cached) {
        try {
          const parsed: unknown = JSON.parse(cached);
          if (isCatalogExerciseArray(parsed)) {
            this.exercises = parsed;
            this.loaded = true;
            void this.refresh();
            return;
          }
        } catch {
          // corrupt/unparseable cache entry: same as "not cached"
        }
      }
      await this.refresh();
    },

    /** Waits for the server, as after a new custom exercise. */
    async refresh() {
      try {
        const fresh = await getExercises();
        this.exercises = fresh;
        this.loaded = true;
        localStorage.setItem(CACHE_KEY, JSON.stringify(fresh));
      } catch {
        // offline and nothing cached yet: `loaded` stays false, caller shows an empty state
      }
    },
  },
});
