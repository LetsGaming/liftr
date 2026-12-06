/** Map tile providers the server relays. The server and the client share this table: the server
 *  picks the upstream per tile, the client shows the matching credit. */
import { boxContains, tileBounds, tileCenter } from "./geo.js";
import { stateAt, type StateId } from "./germanyStates.js";
import { SATELLITE_CREDIT_EOX, STATE_IMAGERY, STATE_MIN_Z } from "./stateImagery.js";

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
    return e.kind === "xyz" ? boxContains(e.coverage, c.lat, c.lng) : e.layers.some((l) => boxContains(l.coverage, c.lat, c.lng));
  });
  return { states: covered, border };
}

/** The credit for the imagery around a point, for the map's attribution line. */
export function satelliteCreditAt(lat: number, lng: number, zoom: number = STATE_MIN_Z): string {
  if (zoom < STATE_MIN_Z) return SATELLITE_CREDIT_EOX;
  const state = stateAt(lat, lng);
  const entry = state ? STATE_IMAGERY[state] : null;
  return entry?.enabled ? `${entry.attribution}, ${SATELLITE_CREDIT_EOX}` : SATELLITE_CREDIT_EOX;
}
