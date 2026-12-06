/** Runs, backed by /api/runs. */
import { defineStore } from "pinia";
import { withLoadState } from "../lib/loadState";
import {
  deleteRun as deleteRunOnServer,
  getRunDetail,
  getRuns,
  importRunFile,
  logManualRun,
  submitLiveRun as submitLiveRunToServer,
  type LiveRunUpload,
  type RunDetail,
  type RunImportResult,
  type RunSummary,
} from "../services/runService";

export type { RunDetail, RunPoint, RunSummary } from "../services/runService";

export const useRunsStore = defineStore("runs", {
  state: () => ({
    runs: [] as RunSummary[],
    loaded: false,
    nextCursor: null as string | null,
    loadingMore: false,
    moreError: false,
    // In-flight detail requests per id, so the route's own beforeEnter prefetch and the page's
    // onMounted load (both call loadDetail for the same id) share one fetch instead of racing two.
    detailInflight: new Map<string, Promise<RunDetail>>(),
  }),
  actions: {
    async load() {
      // offline: list stays whatever it was, no crash
      await withLoadState(getRuns, {
        apply: ({ items, nextCursor }) => {
          this.runs = items;
          this.nextCursor = nextCursor;
          this.moreError = false;
        },
        setLoaded: (v) => (this.loaded = v),
      });
    },

    /** Offline there is no copy of a later page: the loaded runs stay, `moreError` allows a retry. */
    async loadMore() {
      if (!this.nextCursor || this.loadingMore) return;
      this.loadingMore = true;
      this.moreError = false;
      try {
        const { items, nextCursor } = await getRuns(this.nextCursor);
        const known = new Set(this.runs.map((r) => r.id));
        this.runs.push(...items.filter((r) => !known.has(r.id)));
        this.nextCursor = nextCursor;
      } catch {
        this.moreError = true;
      } finally {
        this.loadingMore = false;
      }
    },

    async loadDetail(id: string): Promise<RunDetail> {
      const inflight = this.detailInflight.get(id);
      if (inflight) return inflight;
      const promise = getRunDetail(id).finally(() => this.detailInflight.delete(id));
      this.detailInflight.set(id, promise);
      return promise;
    },

    async importFile(file: File): Promise<RunImportResult> {
      const run = await importRunFile(file);
      await this.load();
      return run;
    },

    async logManual(input: {
      name: string | null;
      startedAt: string;
      distanceM: number;
      durationS: number;
      plannedRouteId?: string | null;
      elevationGainM?: number | null;
    }) {
      await logManualRun(input);
      await this.load();
    },

    async submitLiveRun(input: LiveRunUpload): Promise<RunSummary> {
      const run = await submitLiveRunToServer(input);
      await this.load();
      return run;
    },

    async deleteRun(id: string) {
      await deleteRunOnServer(id);
      this.runs = this.runs.filter((r) => r.id !== id);
    },
  },
});
