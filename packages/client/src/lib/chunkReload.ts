/**
 * A deploy replaces the lazy chunks, so a page that is still open fails to load the next one.
 * A reload gets the new app.
 */
import type { Router } from "vue-router";

const RELOADED_KEY = "liftr.chunkReload";

/** The texts of Chromium, Firefox, Safari and Vite's CSS preload. */
const CHUNK_ERROR = /dynamically imported module|Importing a module script failed|Unable to preload CSS/i;

export function installChunkReload(router: Router, reload = (path: string) => window.location.assign(path)): void {
  router.onError((error, to) => {
    if (!CHUNK_ERROR.test(String((error as Error)?.message)) || !navigator.onLine) return;
    // Stays set until a page loads, so a chunk that is really gone cannot cause a reload loop.
    if (sessionStorage.getItem(RELOADED_KEY)) return;
    sessionStorage.setItem(RELOADED_KEY, "1");
    reload(to.fullPath);
  });
  router.afterEach((_to, _from, failure) => {
    if (!failure) sessionStorage.removeItem(RELOADED_KEY);
  });
}
