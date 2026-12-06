/**
 * Per-routine action menu (⋮ → edit / duplicate / delete) plus the routine-builder modal's
 * open/edit state: coupled because editing opens the same builder "+ Neue Routine" does, just
 * pre-filled. Extracted out of WorkoutPage.vue. The menu open/close mechanics themselves (one
 * open id at a time, outside-click/Escape dismissal) live in useCardMenu, shared with
 * RouteList.vue.
 */
import { ref } from "vue";
import { t } from "../i18n";
import { useCardMenu } from "./useCardMenu";
import { useConfirmTap } from "./useConfirmTap";
import { useToast } from "./useToast";
import type { useRoutineStore, Routine } from "../stores/routineStore";

export function useRoutineManagement(routineStore: ReturnType<typeof useRoutineStore>) {
  const { openMenuId, toggleMenu, closeMenu } = useCardMenu();
  const { toast } = useToast();
  const editingRoutine = ref<Routine | null>(null);
  const showBuilder = ref(false);

  /** Tap-twice confirm: no native confirm() dialog (those block automation and are jarring on
   *  mobile). */
  const deleteConfirm = useConfirmTap((routineId) => {
    if (routineId) routineStore.remove(routineId).catch(() => toast(t("common.deleteFailed")));
  });

  function editRoutine(routine: Routine) {
    closeMenu();
    editingRoutine.value = routine;
    showBuilder.value = true;
  }

  async function duplicateRoutine(routine: Routine) {
    closeMenu();
    try {
      await routineStore.duplicate(routine);
    } catch {
      toast(t("common.saveFailed"));
    }
  }

  function onRoutineCreated() {
    showBuilder.value = false;
    editingRoutine.value = null;
  }

  return {
    openMenuId,
    editingRoutine,
    showBuilder,
    deleteConfirm,
    toggleMenu,
    editRoutine,
    duplicateRoutine,
    onRoutineCreated,
  };
}
