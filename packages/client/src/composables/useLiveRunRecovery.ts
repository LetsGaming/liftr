/** The unsaved live run that no screen shows, as after an app restart or a failed upload. */
import { computed, ref, shallowRef } from "vue";
import { loadLiveRunSession } from "../lib/idb";
import type { LiveRunSession } from "../lib/liveRunSession";
import { recordScope } from "../lib/ownerScope";
import { createRunRecorder } from "../lib/runRecorder";

const unsaved = shallowRef<{ session: LiveRunSession; recording: boolean } | null>(null);
const openScreens = ref(0);

async function refresh() {
  try {
    const session = await loadLiveRunSession(recordScope());
    if (!session) return void (unsaved.value = null);
    const recording = await createRunRecorder().isRecording(session.clientId);
    unsaved.value = { session, recording };
  } catch (err) {
    console.warn("looking for an unsaved run failed", err);
  }
}

export function liveRunScreenOpened() {
  openScreens.value++;
}

export function liveRunScreenClosed() {
  openScreens.value--;
  void refresh();
}

export function useLiveRunRecovery() {
  return {
    unsaved: computed(() => (openScreens.value > 0 ? null : unsaved.value)),
    refresh,
  };
}
