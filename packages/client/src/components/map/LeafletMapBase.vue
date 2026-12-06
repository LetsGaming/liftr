<script setup lang="ts">
/**
 * Single place that creates a Leaflet map instance, attaches the OSM tile layer, and keeps it
 * correctly sized. Every map component (RunMap, RouteMapEditor, RouteThumbnail) mounts this and
 * adds its own layers/markers/handlers in response to `ready`: this component owns only the
 * lifecycle, not any domain rendering.
 *
 * The resize handling is the actual bug fix this consolidation buys: a `ResizeObserver` that
 * calls `invalidateSize()` for the component's entire lifetime, not a one-shot
 * `requestAnimationFrame` after mount. Leaflet measures its container once at creation and caches
 * that size; if the container is still animating into its final size at that point (e.g. a sheet
 * modal's open transition), a one-shot invalidate fired too early leaves the map painting only a
 * stale tile island in one corner: reproduced in `RouteMapEditor.vue` before this component
 * existed. A live `ResizeObserver` has no such timing dependency: it fires whenever the box's real
 * size settles, whatever caused that, for as long as the map is mounted.
 */
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { t } from "../../i18n";
import { basemapCredit, createTileLayer, type BasemapId, type TokenTileLayer } from "../../lib/leafletTheme";
import { getTileToken } from "../../lib/tileToken";
import { useBasemap } from "../../composables/useBasemap";
import { useThirdPartyRequests } from "../../composables/useThirdPartyRequests";

const props = withDefaults(
  defineProps<{
    mapOptions?: Partial<L.MapOptions>;
    initialView?: { center: [number, number]; zoom: number };
    lazy?: boolean;
    /** Pins the tile layer to this basemap, ignoring the shared standard/satellite preference:
     *  RouteThumbnail.vue passes "standard" so a small inert route-card preview stays consistent
     *  regardless of what the user last picked on a real map. Omit to follow the shared preference
     *  (useBasemap.ts) like every interactive map does. */
    basemap?: BasemapId;
    /** Show the "map tiles are off" note while tiles are off. A tiny inert preview turns it off. */
    tilesNote?: boolean;
  }>(),
  { tilesNote: true },
);

const emit = defineEmits<{ ready: [map: L.Map]; resize: [] }>();

const { basemap: sharedBasemap } = useBasemap();
const { mapTilesEnabled } = useThirdPartyRequests();

/** The server's token lives an hour: the layer gets a fresh one well before that. A failed tile also
 *  checks the token's age, because an expired token looks like any other failed tile to the browser. */
const TOKEN_CHECK_MS = 4 * 60_000;
const TILE_ERROR_GAP_MS = 30_000;
const RETRY_MS = [5_000, 15_000, 45_000];

const container = ref<HTMLDivElement | null>(null);
let map: L.Map | null = null;
let tileLayer: TokenTileLayer | null = null;
let activeBasemap: BasemapId | null = null;
let credit: string | null = null;
// Bumped whenever the wanted layers change, so an answer that arrives late is dropped.
let layerGeneration = 0;
let tokenTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let lastTileErrorCheck = 0;
let intersectionObserver: IntersectionObserver | null = null;
let resizeObserver: ResizeObserver | null = null;
let resizeRaf: number | null = null;

function syncCredit() {
  if (!map || !activeBasemap || activeBasemap !== "satellite") return;
  const b = map.getBounds();
  const next = basemapCredit("satellite", { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() }, map.getZoom());
  if (next === credit) return;
  if (credit) map.attributionControl?.removeAttribution(credit);
  map.attributionControl?.addAttribution(next);
  credit = next;
}

function dropCredit() {
  if (credit) map?.attributionControl?.removeAttribution(credit);
  credit = null;
}

async function refreshTokenNow() {
  const layer = tileLayer;
  if (!layer) return;
  // getTileToken fetches only when the held token is older than 50 minutes (or belongs to another
  // session), so a failed tile that has another cause sends no request.
  const token = await getTileToken();
  if (token && tileLayer === layer && layer.options.t !== token) {
    layer.options.t = token;
    layer.redraw();
  }
}

function onTileError() {
  const now = Date.now();
  if (now - lastTileErrorCheck < TILE_ERROR_GAP_MS) return;
  lastTileErrorCheck = now;
  void refreshTokenNow();
}

function stopTimers() {
  if (tokenTimer) clearInterval(tokenTimer);
  if (retryTimer) clearTimeout(retryTimer);
  tokenTimer = null;
  retryTimer = null;
}

function removeBaseLayers() {
  layerGeneration++;
  stopTimers();
  tileLayer?.remove();
  tileLayer = null;
  activeBasemap = null;
  dropCredit();
}

/** Puts the layer for `resolved` on the map. The token request is the only network call before
 *  the first tile, and it goes to the Liftr server. With no token (server unreachable) the map
 *  stays plain and the request is tried again a few times. */
async function applyBaseLayers(resolved: BasemapId, attempt = 0) {
  if (!map || !mapTilesEnabled.value) return;
  const generation = ++layerGeneration;
  const token = await getTileToken();
  if (generation !== layerGeneration || !map || !mapTilesEnabled.value) return;
  if (!token) {
    const delay = RETRY_MS[attempt];
    if (delay !== undefined) retryTimer = setTimeout(() => void applyBaseLayers(resolved, attempt + 1), delay);
    return;
  }
  // The new layer goes on before the old one comes off, so there is never a frame with no tiles
  // under the route line and the markers.
  const next = createTileLayer(resolved, token);
  next.addTo(map);
  next.on("tileerror", onTileError);
  tileLayer?.remove();
  tileLayer = next;
  dropCredit();
  activeBasemap = resolved;
  syncCredit();
  if (tokenTimer) clearInterval(tokenTimer);
  tokenTimer = setInterval(() => void refreshTokenNow(), TOKEN_CHECK_MS);
}

function createMap(el: HTMLDivElement) {
  map = L.map(el, { attributionControl: true, zoomControl: true, ...props.mapOptions });
  if (props.initialView) map.setView(props.initialView.center, props.initialView.zoom);
  map.on("moveend", syncCredit);
  if (mapTilesEnabled.value) void applyBaseLayers(props.basemap ?? sharedBasemap.value);

  resizeObserver = new ResizeObserver(() => {
    if (resizeRaf != null) cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = null;
      map?.invalidateSize();
      emit("resize");
    });
  });
  resizeObserver.observe(el);

  emit("ready", map);
}

// Only reacts to the shared preference when `basemap` isn't pinning this map to one: see the
// prop doc above. The getter short-circuits past `sharedBasemap.value` entirely while pinned, so
// Vue never even tracks it as a dependency and this watcher simply never fires in that case.
watch(
  () => (props.basemap ? null : sharedBasemap.value),
  (next) => {
    if (!next || !map || !mapTilesEnabled.value) return;
    void applyBaseLayers(next);
  },
);

// Off: no tile layer exists afterwards, so no tile request and no token request starts. On: the
// layer comes back for the current basemap.
watch(mapTilesEnabled, (enabled) => {
  if (!map) return;
  removeBaseLayers();
  if (enabled) void applyBaseLayers(props.basemap ?? sharedBasemap.value);
});

onMounted(() => {
  if (!container.value) return;
  const el = container.value;
  if (props.lazy) {
    intersectionObserver = new IntersectionObserver((entries) => {
      if (!entries[0]?.isIntersecting) return;
      intersectionObserver?.disconnect();
      intersectionObserver = null;
      createMap(el);
    });
    intersectionObserver.observe(el);
  } else {
    createMap(el);
  }
});

onBeforeUnmount(() => {
  intersectionObserver?.disconnect();
  intersectionObserver = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (resizeRaf != null) cancelAnimationFrame(resizeRaf);
  layerGeneration++;
  stopTimers();
  map?.remove();
  map = null;
  tileLayer = null;
});

defineExpose({
  getMap: () => map,
  invalidateSize: () => map?.invalidateSize(),
});
</script>

<template>
  <div class="leaflet-map-wrap">
    <div ref="container" class="leaflet-map-base" />
    <p v-if="tilesNote && !mapTilesEnabled" class="leaflet-map-note">{{ t("map.tilesOff") }}</p>
  </div>
</template>

<style scoped>
.leaflet-map-wrap {
  position: relative;
  width: 100%;
  height: 100%;
}
.leaflet-map-base {
  width: 100%;
  height: 100%;
}
/* Above Leaflet's tile and overlay panes, below its controls (z-index 1000). */
.leaflet-map-note {
  position: absolute;
  left: 8px;
  bottom: 8px;
  z-index: 800;
  margin: 0;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 0.75rem;
  color: var(--dim);
  background: var(--surface);
  border: 1px solid var(--line);
  pointer-events: none;
}
</style>
