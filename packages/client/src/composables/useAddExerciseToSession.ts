/**
 * Mid-session "add exercise": a busy squat rack or a piece of equipment in use would otherwise
 * dead-end the workout or force cancelling it entirely. Extracted out of WorkoutPage.vue.
 */
import { computed, ref } from "vue";
import { DEFAULT_TARGET_SETS } from "@liftr/shared";
import type { useActiveWorkoutStore } from "../stores/activeWorkoutStore";
import type { CatalogExercise } from "../stores/catalogStore";

export function useAddExerciseToSession(
  activeWorkoutStore: ReturnType<typeof useActiveWorkoutStore>,
  catalogExercises: () => CatalogExercise[],
  exerciseName: (slug: string, name?: string | null) => string,
) {
  const showAddExercise = ref(false);
  const addExerciseSearch = ref("");

  const addExerciseCandidates = computed(() =>
    catalogExercises()
      .filter((e) => exerciseName(e.slug, e.name).toLowerCase().includes(addExerciseSearch.value.toLowerCase()))
      .slice(0, 30),
  );

  async function addExerciseToSession(ex: CatalogExercise) {
    await activeWorkoutStore.addExercise({
      exerciseId: ex.id,
      name: exerciseName(ex.slug, ex.name),
      isBodyweight: ex.isBodyweight,
      targetSets: DEFAULT_TARGET_SETS,
    });
    showAddExercise.value = false;
    addExerciseSearch.value = "";
  }

  return { showAddExercise, addExerciseSearch, addExerciseCandidates, addExerciseToSession };
}
