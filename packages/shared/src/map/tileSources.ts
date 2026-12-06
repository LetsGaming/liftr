/** Map tile providers the server relays. The server and the client share this table: the server
 *  picks the upstream per tile, the client shows the matching credit. */
import { boxContains, tileBounds, tileCenter, type GeoBox } from "./geo.js";
import { stateAt, type StateId } from "./germanyStates.js";
import { BERLIN_CREDIT_FOR_BB, SATELLITE_CREDIT_EOX, STATE_IMAGERY, STATE_MIN_Z } from "./stateImagery.js";

export const TILE_PROVIDERS = ["osm", "satellite"] as const;
export type TileProvider = (typeof TILE_PROVIDERS)[number];

/** Highest zoom the server accepts, per provider. EOX serves up to z18. */
export const TILE_MAX_Z: Record<TileProvider, number> = { osm: 19, satellite: 18 };

/** A border tile has another state or a foreign country within this distance of its centre. */
const BORDER_MARGIN_M = 1000;

export interface TileStatePlan {
  /** States to ask, the state of the tile centre first, then the neighbours near the tile. */
  states: StateId[];
  /** True when the tile lies near a state border or the border of Germany. */
  border: boolean;
}

/** Which state services can have imagery for a tile. Sample points are the centre, the four corners
 *  and four points BORDER_MARGIN_M from the centre; a second state or a point outside Germany among
 *  them marks a border tile. Below STATE_MIN_Z there is none (the satellite overview is used). */
export function tileStatePlan(z: number, x: number, y: number): TileStatePlan {
  if (z < STATE_MIN_Z) return { states: [], border: false };
  const b = tileBounds(z, x, y);
  const c = tileCenter(z, x, y);
  const dLat = BORDER_MARGIN_M / 111_320;
  const dLng = dLat / Math.cos((c.lat * Math.PI) / 180);
  const samples: Array<[number, number]> = [
    [c.lat, c.lng],
    [b.north, b.west],
    [b.north, b.east],
    [b.south, b.west],
    [b.south, b.east],
    [c.lat + dLat, c.lng],
    [c.lat - dLat, c.lng],
    [c.lat, c.lng + dLng],
    [c.lat, c.lng - dLng],
  ];
  const found = samples.map(([lat, lng]) => stateAt(lat, lng));
  const states: StateId[] = [];
  for (const s of found) if (s && !states.includes(s)) states.push(s);
  const border = found.some((s) => s === null) || states.length > 1;
  const covered = states.filter((id) => {
    const e = STATE_IMAGERY[id];
    if (!e.enabled) return false;
    return e.kind === "xyz" ? boxContains(e.coverage, c.lat, c.lng) : e.layers.some((l) => boxContains(l.coverage, c.lat, c.lng));
  });
  return { states: covered, border };
}

/** The credit for the imagery in a map view, for the attribution line: the credit of every enabled
 *  state found at the centre, the corners and the edge midpoints of the view, then the EOX credit.
 *  Below STATE_MIN_Z only the EOX credit applies. Brandenburg's service covers Berlin, and its licence
 *  asks for a Berlin credit when Berlin data is shown, so that credit is added when both are in view. */
export function satelliteCreditFor(view: GeoBox, zoom: number): string {
  if (zoom < STATE_MIN_Z) return SATELLITE_CREDIT_EOX;
  const midLat = (view.north + view.south) / 2;
  const midLng = (view.west + view.east) / 2;
  const lats = [midLat, view.north, view.south];
  const lngs = [midLng, view.west, view.east];
  const found: StateId[] = [];
  for (const lat of lats) {
    for (const lng of lngs) {
      const id = stateAt(lat, lng);
      if (id && !found.includes(id)) found.push(id);
    }
  }
  const credits = found.filter((id) => STATE_IMAGERY[id].enabled).map((id) => STATE_IMAGERY[id].attribution);
  if (found.includes("BB") && found.includes("BE") && STATE_IMAGERY.BB.enabled) credits.push(BERLIN_CREDIT_FOR_BB);
  return [...credits, SATELLITE_CREDIT_EOX].join(", ");
}
