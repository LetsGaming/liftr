/**
 * Per-device switches for the two requests the client sends straight to third parties: the
 * GitHub release check (useAppUpdate.ts) and map tiles (LeafletMapBase.vue). Module-scope refs,
 * like useBasemap.ts, so a change reaches every mounted map and the next update check at once.
 * Both default to on. Stored in localStorage so the switches work offline.
 */
import { ref, watch } from "vue";

const UPDATE_CHECK_KEY = "liftr.privacy.updateCheck";
const MAP_TILES_KEY = "liftr.privacy.mapTiles";

function readEnabled(key: string): boolean {
  try {
    return localStorage.getItem(key) !== "off";
  } catch {
    return true;
  }
}

function persist(key: string, enabled: boolean): void {
  try {
    localStorage.setItem(key, enabled ? "on" : "off");
  } catch {
    // storage unavailable: the switch still works until the next reload
  }
}

const updateCheckEnabled = ref(readEnabled(UPDATE_CHECK_KEY));
const mapTilesEnabled = ref(readEnabled(MAP_TILES_KEY));

watch(updateCheckEnabled, (v) => persist(UPDATE_CHECK_KEY, v));
watch(mapTilesEnabled, (v) => persist(MAP_TILES_KEY, v));

export function useThirdPartyRequests() {
  return { updateCheckEnabled, mapTilesEnabled };
}
