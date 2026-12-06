import states from "./germanyStates.json" with { type: "json" };
import type { GeoBox } from "./geo.js";

/** ISO 3166-2:DE codes of the 16 states. */
export const STATE_IDS = ["BW", "BY", "BE", "BB", "HB", "HH", "HE", "MV", "NI", "NW", "RP", "SL", "SN", "ST", "SH", "TH"] as const;
export type StateId = (typeof STATE_IDS)[number];

interface Ring {
  /** Longitude, latitude pairs in degrees. */
  pts: Float64Array;
  box: GeoBox;
}

let rings: Array<{ state: StateId; ring: Ring }> | null = null;

/** Decodes the simplified borders built by scripts/build-german-states.mjs: flat integer pairs in
 *  1e-4 degrees, the first absolute and every further one a step from the previous point. */
function load(): Array<{ state: StateId; ring: Ring }> {
  if (rings) return rings;
  const out: Array<{ state: StateId; ring: Ring }> = [];
  for (const state of STATE_IDS) {
    for (const flat of (states as Record<string, number[][]>)[state] ?? []) {
      const pts = new Float64Array(flat.length);
      let x = 0;
      let y = 0;
      const box: GeoBox = { west: 180, south: 90, east: -180, north: -90 };
      for (let i = 0; i < flat.length; i += 2) {
        x += flat[i]!;
        y += flat[i + 1]!;
        const lon = x / 1e4;
        const lat = y / 1e4;
        pts[i] = lon;
        pts[i + 1] = lat;
        box.west = Math.min(box.west, lon);
        box.east = Math.max(box.east, lon);
        box.south = Math.min(box.south, lat);
        box.north = Math.max(box.north, lat);
      }
      out.push({ state, ring: { pts, box } });
    }
  }
  rings = out;
  return out;
}

function inRing(ring: Ring, lat: number, lng: number): boolean {
  const b = ring.box;
  if (lng < b.west || lng > b.east || lat < b.south || lat > b.north) return false;
  const p = ring.pts;
  let inside = false;
  for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
    const xi = p[i]!;
    const yi = p[i + 1]!;
    const xj = p[j]!;
    const yj = p[j + 1]!;
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The German state a point lies in, or null outside Germany. A point is inside a state when it
 *  lies in an odd number of that state's rings (islands and holes). The borders are simplified to
 *  about 150 m, so a point within a few hundred metres of an edge can fall on either side. */
export function stateAt(lat: number, lng: number): StateId | null {
  const hits = new Map<StateId, number>();
  for (const { state, ring } of load()) {
    if (inRing(ring, lat, lng)) hits.set(state, (hits.get(state) ?? 0) + 1);
  }
  for (const [state, n] of hits) if (n % 2 === 1) return state;
  return null;
}
