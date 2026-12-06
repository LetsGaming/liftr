/* global self, caches */
// Imported by the generated service worker (vite.config.ts). Earlier versions stored API answers
// in the first two caches, which any later user of the browser could read, and map tiles loaded
// straight from third parties in the other three. Tiles now come from the Liftr server and are
// not stored here.
self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.all(["liftr-api", "liftr-catalog", "osm-tiles", "esri-satellite-tiles", "esri-labels-tiles"].map((name) => caches.delete(name))));
});
