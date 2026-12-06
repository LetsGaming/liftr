/**
 * Starting a workout (from a saved routine, or the ad-hoc "Quick Start" fallback): extracted
 * out of WorkoutPage.vue so the dashboard's launchpad card (OverviewPage.vue) can start a
 * workout with one tap too, without a second, drifting copy of this logic. Both call sites
 * share the same "last time" fetch, mesocycle weight scaling, and store.start() call.
 */
import { applyMesocycleWeek, DEFAULT_TARGET_SETS } from "@liftr/shared";
import { ref } from "vue";
import { getExerciseHistory } from "../services/exerciseService";
import { recommendExercises } from "../services/routineService";
import { useActiveWorkoutStore, type StartExerciseInput } from "../stores/activeWorkoutStore";
import { useCatalogStore } from "../stores/catalogStore";
import type { Routine } from "../stores/routineStore";
import { useExerciseName } from "./useExerciseName";
import { refusedStartWorkoutId } from "./useWorkoutChrome";

const RECOMMENDATION_WAIT_MS = 1500;

export function useStartRoutine() {
  const store = useActiveWorkoutStore();
  const catalog = useCatalogStore();
  const { exerciseName } = useExerciseName();
  const starting = ref(false);

  async function fetchLastTime(exerciseId: string) {
    try {
      const sets = await getExerciseHistory(exerciseId);
      const bySetIndex = new Map<number, { weightKg: number | null; reps: number }>();
      for (const s of sets) if (!bySetIndex.has(s.setIndex)) bySetIndex.set(s.setIndex, s);
      // Reps always defaulted to 0 on a new workout: this used to fill a missing set index with
      // `{ weightKg: null, reps: 0 }`. weightKg's `null` reads as "no history" and
      // activeWorkoutStore's seeding falls back to the routine's target: but reps' `0` is a
      // real number, not nullish, so that same `?? target.reps` fallback never fired for reps
      // and it silently stayed 0 forever. `reps: null` here makes "no history for this set"
      // symmetric with weightKg, and lets the target fallback work.
      return Array.from({ length: 5 }, (_, i) => bySetIndex.get(i) ?? { weightKg: null, reps: null });
    } catch {
      return undefined; // offline with nothing cached: start fresh, no "last time" reference
    }
  }

  /** A workout that another tab runs gets that page's own notice instead. */
  function offerRunningWorkout() {
    if (store.isActive && !store.otherTab) refusedStartWorkoutId.value = store.workoutId;
  }

  async function refused(): Promise<boolean> {
    if (!(await store.refusesStart())) return false;
    offerRunningWorkout();
    return true;
  }

  /** The workout is on screen before any history request answers: each answer then fills in
   *  its own exercise. A failed or hanging request leaves the routine's targets in place. */
  function fillLastTime(workoutId: string | null, inputs: StartExerciseInput[], weekPercent = 100) {
    if (!workoutId) return;
    for (const input of inputs) {
      void fetchLastTime(input.exerciseId).then((lastTime) => {
        if (!lastTime) return;
        const scaled =
          weekPercent !== 100
            ? lastTime.map((s) => ({ ...s, weightKg: applyMesocycleWeek(s.weightKg, weekPercent) }))
            : lastTime;
        store.applyLastTime(workoutId, { ...input, lastTime: scaled });
      });
    }
  }

  async function startRoutine(routine: Routine) {
    starting.value = true;
    try {
      if (await refused()) return;
      // This week's mesocycle intensity % scales the suggested starting weight.
      const weekPercent = routine.mesocycle?.weekPercents[routine.mesocycle.currentWeek - 1] ?? 100;

      const inputs: StartExerciseInput[] = routine.routineExercises
        .slice()
        .sort((a, b) => a.orderIndex - b.orderIndex)
        .map((re) => ({
          exerciseId: re.exercise.id,
          name: exerciseName(re.exercise.slug, re.exercise.name),
          isBodyweight: re.exercise.isBodyweight,
          targetSets: re.targetSets,
          supersetGroup: re.supersetGroup,
          restBetweenSetsSeconds: re.restBetweenSetsSeconds,
          restAfterExerciseSeconds: re.restAfterExerciseSeconds,
        }));
      if (!(await store.start(routine.id, routine.name, inputs))) offerRunningWorkout();
      else fillLastTime(store.workoutId, inputs, weekPercent);
    } finally {
      starting.value = false;
    }
  }

  async function quickStart() {
    starting.value = true;
    try {
      if (await refused()) return;
      const exercises = catalog.exercises.slice(0, 4);

      // Same server-side recommendation engine the muscle-group suggester uses (falls back to the
      // profile's experienceLevel automatically when omitted here). Best-effort and capped: offline,
      // a failed or a slow request keeps the flat default rather than blocking Quick Start.
      const recommended = await Promise.race([
        recommendExercises(exercises.map((ex) => ex.id)).catch(() => []),
        new Promise<never[]>((resolve) => setTimeout(() => resolve([]), RECOMMENDATION_WAIT_MS)),
      ]);
      const targetSetsByExerciseId = new Map(recommended.map((r) => [r.exerciseId, r.targetSets]));

      const inputs: StartExerciseInput[] = exercises.map((ex) => ({
        exerciseId: ex.id,
        name: exerciseName(ex.slug, ex.name),
        isBodyweight: ex.isBodyweight,
        targetSets: targetSetsByExerciseId.get(ex.id) ?? DEFAULT_TARGET_SETS,
      }));
      if (!(await store.start(null, "Quick Start", inputs))) offerRunningWorkout();
      else fillLastTime(store.workoutId, inputs);
    } finally {
      starting.value = false;
    }
  }

  return { starting, startRoutine, quickStart, exerciseName };
}
