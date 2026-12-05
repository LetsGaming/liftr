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

  async function startRoutine(routine: Routine) {
    starting.value = true;
    try {
      if (await refused()) return;
      // This week's mesocycle intensity % scales the suggested starting weight.
      const weekPercent = routine.mesocycle?.weekPercents[routine.mesocycle.currentWeek - 1] ?? 100;

      const inputs: StartExerciseInput[] = await Promise.all(
        routine.routineExercises
          .slice()
          .sort((a, b) => a.orderIndex - b.orderIndex)
          .map(async (re): Promise<StartExerciseInput> => {
            const lastTime = await fetchLastTime(re.exercise.id);
            const scaledLastTime =
              weekPercent !== 100 && lastTime
                ? lastTime.map((s) => ({ ...s, weightKg: applyMesocycleWeek(s.weightKg, weekPercent) }))
                : lastTime;
            return {
              exerciseId: re.exercise.id,
              name: exerciseName(re.exercise.slug, re.exercise.name),
              isBodyweight: re.exercise.isBodyweight,
              targetSets: re.targetSets,
              supersetGroup: re.supersetGroup,
              restBetweenSetsSeconds: re.restBetweenSetsSeconds,
              restAfterExerciseSeconds: re.restAfterExerciseSeconds,
              lastTime: scaledLastTime,
            };
          }),
      );
      if (!(await store.start(routine.id, routine.name, inputs))) offerRunningWorkout();
    } finally {
      starting.value = false;
    }
  }

  async function quickStart() {
    starting.value = true;
    try {
      if (await refused()) return;
      const exercises = catalog.exercises.slice(0, 4);

      // Was a flat "8 reps, 0 kg" regardless of the lifter's stated experience level or
      // history: now the same server-side recommendation engine the muscle-group suggester uses
      // (falls back to the profile's experienceLevel automatically when omitted here). Best-effort:
      // offline or a failed request just keeps the flat default rather than blocking Quick Start.
      const recommended = await recommendExercises(exercises.map((ex) => ex.id)).catch(() => []);
      const targetSetsByExerciseId = new Map(recommended.map((r) => [r.exerciseId, r.targetSets]));
      const fallbackTargetSets = DEFAULT_TARGET_SETS;

      const inputs: StartExerciseInput[] = await Promise.all(
        exercises.map(async (ex): Promise<StartExerciseInput> => ({
          exerciseId: ex.id,
          name: exerciseName(ex.slug, ex.name),
          isBodyweight: ex.isBodyweight,
          targetSets: targetSetsByExerciseId.get(ex.id) ?? fallbackTargetSets,
          lastTime: await fetchLastTime(ex.id),
        })),
      );
      if (!(await store.start(null, "Quick Start", inputs))) offerRunningWorkout();
    } finally {
      starting.value = false;
    }
  }

  return { starting, startRoutine, quickStart, exerciseName };
}
