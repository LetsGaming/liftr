/* global self, caches */
// Imported by the generated service worker (vite.config.ts). Earlier versions stored API answers
// in these caches, which any later user of the browser could read.
self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.all(["liftr-api", "liftr-catalog"].map((name) => caches.delete(name))));
});
