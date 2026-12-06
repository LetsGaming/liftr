/**
 * Shared Leaflet setup for every map in the app: reading design tokens as CSS custom properties,
 * and the tile layers (standard + satellite). The layers load their tiles from the Liftr server
 * (lib/tileToken.ts), which relays and caches them under the providers' usage rules: no bulk
 * prefetch, attribution shown. The reasoning lives in docs/adr/0015-tile-and-release-relay.md.
 */
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { satelliteCreditAt, type TileProvider } from "@liftr/shared";
import { tileUrlTemplate } from "./tileToken";

export function cssVar(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export type BasemapId = "standard" | "satellite";

export const OSM_CREDIT = "© OpenStreetMap contributors";

/** Leaflet fills unknown options into the URL template, so `t` is the token of `?t={t}`. */
export type TokenTileLayer = L.TileLayer & { options: L.TileLayerOptions & { t: string } };

const PROVIDER_OF: Record<BasemapId, TileProvider> = { standard: "osm", satellite: "satellite" };

/** The credit for a basemap around a point. The satellite credit depends on the place and the zoom:
 *  the official state orthophotos from zoom 15 inside Germany, EOX Sentinel-2 imagery elsewhere. */
export function basemapCredit(basemap: BasemapId, lat: number, lng: number, zoom?: number): string {
  return basemap === "satellite" ? satelliteCreditAt(lat, lng, zoom) : OSM_CREDIT;
}

/**
 * A tile layer that reads from the Liftr server. `token` fills the `{t}` placeholder and can be
 * replaced later through `layer.options.t`.
 *
 * Satellite imagery is served up to zoom 18, so the layer stretches those tiles one level further
 * instead of showing blanks at the closest zoom.
 *
 * The satellite layer has no attribution of its own: LeafletMapBase.vue keeps the credit current
 * for the map position.
 */
export function createTileLayer(basemap: BasemapId, token: string): TokenTileLayer {
  return L.tileLayer(tileUrlTemplate(PROVIDER_OF[basemap]), {
    attribution: basemap === "standard" ? OSM_CREDIT : "",
    maxZoom: 19,
    ...(basemap === "satellite" ? { maxNativeZoom: 18 } : {}),
    t: token,
  } as L.TileLayerOptions) as TokenTileLayer;
}
