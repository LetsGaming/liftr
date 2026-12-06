/**
 * Unified workout+run feed, backed by /api/history.
 * Read-only. Offline, only the first page has a copy (services/historyService.ts): history is a
 * review surface, not the logging loop.
 */
import { defineStore } from "pinia";
import { withLoadState } from "../lib/loadState";
import { getHistoryPage, getWeeklyVolume, type HistoryItem, type WeeklyVolumeBucket } from "../services/historyService";
import { deleteWorkout as deleteWorkoutOnServer, getWorkout, type WorkoutDetail } from "../services/workoutService";

export type { HistoryItem };
export type { WorkoutDetail, WorkoutDetailExercise, WorkoutSetDetail } from "../services/workoutService";

export const useHistoryStore = defineStore("history", {
  state: () => ({
    items: [] as HistoryItem[],
    loaded: false,
    error: false,
    nextCursor: null as string | null,
    loadingMore: false,
    /** Server aggregate over all finished workouts of the last 8 rolling weeks, oldest first: the
     *  loaded history page holds only the newest 20 items, so it cannot answer this. */
    weeklyVolume: Array.from({ length: 8 }, () => ({ volumeKg: 0, workoutCount: 0 })) as WeeklyVolumeBucket[],
    weeklyLoaded: false,
    weeklyError: false,
    // per-id cache for the detail page: GET /api/workouts/:id existed and was never called
    // from anywhere in the client before this.
    detailCache: new Map<string, WorkoutDetail>(),
    // In-flight requests per id, so the route's own beforeEnter prefetch and the page's onMounted
    // load (both call loadWorkout for the same id) share one fetch instead of racing two.
    detailInflight: new Map<string, Promise<WorkoutDetail | null>>(),
  }),
  actions: {
    async load() {
      await withLoadState(getHistoryPage, {
        apply: ({ items, nextCursor }) => {
          this.items = items;
          this.nextCursor = nextCursor;
        },
        setLoaded: (v) => (this.loaded = v),
        setError: (v) => (this.error = v),
      });
    },

    async loadWeeklyVolume() {
      await withLoadState(getWeeklyVolume, {
        apply: ({ weeks }) => (this.weeklyVolume = weeks),
        setLoaded: (v) => (this.weeklyLoaded = v),
        setError: (v) => (this.weeklyError = v),
      });
    },

    /** Was fetched and silently discarded before: history was permanently capped at 20 rows. */
    async loadMore() {
      if (!this.nextCursor || this.loadingMore) return;
      this.loadingMore = true;
      try {
        const { items, nextCursor } = await getHistoryPage(this.nextCursor);
        this.items.push(...items);
        this.nextCursor = nextCursor;
      } finally {
        this.loadingMore = false;
      }
    },

    async loadWorkout(id: string): Promise<WorkoutDetail | null> {
      const cached = this.detailCache.get(id);
      if (cached) return cached;
      const inflight = this.detailInflight.get(id);
      if (inflight) return inflight;
      const promise = (async () => {
        try {
          const detail = await getWorkout(id);
          this.detailCache.set(id, detail);
          return detail;
        } catch {
          return null;
        } finally {
          this.detailInflight.delete(id);
        }
      })();
      this.detailInflight.set(id, promise);
      return promise;
    },

    /** The server cascades sets and recomputes rank for every touched exercise
     *  (server's routes/workouts.ts), so LP/XP are already correct by the time this resolves;
     *  this just drops the row from local state so the feed and detail cache don't show a
     *  workout that no longer exists. */
    async deleteWorkout(id: string) {
      await deleteWorkoutOnServer(id);
      this.items = this.items.filter((i) => !(i.kind === "workout" && i.id === id));
      this.detailCache.delete(id);
    },
  },
});
