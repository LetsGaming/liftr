/**
 * Routine (template) CRUD. This is the one place friction is acceptable: you
 * build a routine once, then "one-tap start" reuses it forever. Talks to /api/routines
 * directly (not through the offline sync queue): building/editing a routine is a planning
 * activity done at a desk with signal, not part of the gym-basement logging loop.
 */
import { clampSetTarget } from "@liftr/shared";
import { defineStore } from "pinia";
import { withLoadState } from "../lib/loadState";
import {
  advanceMesocycle,
  createRoutine,
  deleteRoutine,
  endMesocycle,
  getRoutines,
  startMesocycle,
  suggestExercises,
  updateRoutine,
  type Routine,
  type RoutineExerciseInput,
  type SuggestedExercise,
} from "../services/routineService";

export type { Mesocycle, Routine, RoutineExercise, RoutineExerciseInput, SetTarget, SuggestedExercise } from "../services/routineService";

export const useRoutineStore = defineStore("routine", {
  state: () => ({
    routines: [] as Routine[],
    loaded: false,
    error: false,
  }),
  getters: {
    /** Resolves a single routine by id for the `/routines/:id` Routine Overview route:
     *  everything the overview screen needs (exercises, targetSets,
     *  weights/reps) is already present on the hydrated `Routine` objects `load()` returns, so
     *  this is a pure lookup, no new fetch. Returns `undefined` for an unknown id (bogus deep
     *  link), which the page renders as its not-found state rather than a crash. */
    byId: (state) => (id: string) => state.routines.find((r) => r.id === id),
  },
  actions: {
    async load() {
      await withLoadState(getRoutines, {
        apply: (routines) => (this.routines = routines),
        setLoaded: (v) => (this.loaded = v),
        setError: (v) => (this.error = v),
      });
    },

    async create(name: string, exercises: RoutineExerciseInput[]) {
      const routine = await createRoutine(name, exercises);
      await this.load();
      return routine;
    },

    async remove(id: string) {
      await deleteRoutine(id);
      this.routines = this.routines.filter((r) => r.id !== id);
    },

    /**
     * Edit an existing routine (rename and/or replace its exercise list wholesale, including
     * order and supersets). The server side of this (`PATCH /api/routines/:id`) has existed
     * since the routine routes were first built: it was simply never called from the client,
     * so the only "edit" path was delete-and-rebuild. `exercises` replaces the full list; omit
     * it to only rename.
     */
    async update(id: string, payload: { name?: string; exercises?: RoutineExerciseInput[] }) {
      await updateRoutine(id, payload);
      await this.load();
    },

    async duplicate(routine: Routine) {
      const exercises: RoutineExerciseInput[] = routine.routineExercises
        .slice()
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .map((re) => ({
          exerciseId: re.exerciseId,
          orderIndex: re.orderIndex,
          // A routine stored with out-of-range targets would otherwise be refused as a copy.
          targetSets: re.targetSets.map(clampSetTarget),
          supersetGroup: re.supersetGroup,
          restBetweenSetsSeconds: re.restBetweenSetsSeconds,
          restAfterExerciseSeconds: re.restAfterExerciseSeconds,
        }));
      return this.create(`${routine.name} (Kopie)`, exercises);
    },

    async startMesocycle(routineId: string, totalWeeks: number) {
      await startMesocycle(routineId, totalWeeks);
      await this.load();
    },

    async endMesocycle(routineId: string) {
      await endMesocycle(routineId);
      await this.load();
    },

    /** Called once a finished workout's routine has an active cycle: fire-and-forget from finishWorkout(). */
    async advanceMesocycle(routineId: string) {
      await advanceMesocycle(routineId);
      await this.load();
    },

    /**
     * Routine-list drag-reorder. Persists every routine whose position changed as a result of
     * one drag, then reloads so the server's own orderIndex-sorted GET stays the single source
     * of truth for display order (no client-side re-sort of the in-memory list: avoids the
     * two ever disagreeing after a failed/partial request).
     */
    async reorder(orderedIds: string[]) {
      const updates = orderedIds
        .map((id, index) => ({ id, index }))
        .filter(({ id, index }) => this.routines.find((r) => r.id === id)?.orderIndex !== index);
      await Promise.all(updates.map(({ id, index }) => updateRoutine(id, { orderIndex: index })));
      await this.load();
    },

    /** Quickly create a routine from past training stats and a selection of muscle groups:
     *  server analyzes stats (or falls back to entry-level standards for a brand-new lifter)
     *  and returns a draft exercise list + recommended sets/reps/weight for the wizard to
     *  prefill, never saved until the user reviews and taps save themselves. */
    async suggest(muscleSlugs: string[], exercisesPerMuscle?: number): Promise<SuggestedExercise[]> {
      return suggestExercises(muscleSlugs, exercisesPerMuscle);
    },
  },
});
