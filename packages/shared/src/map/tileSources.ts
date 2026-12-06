/** Map tile providers the server relays. The server and the client share this table: the server
 *  picks the upstream per tile, the client shows the matching credit. */

export const TILE_PROVIDERS = ["osm", "satellite"] as const;
export type TileProvider = (typeof TILE_PROVIDERS)[number];

/** Highest zoom the server accepts, per provider. EOX serves up to z18. */
export const TILE_MAX_Z: Record<TileProvider, number> = { osm: 19, satellite: 18 };

export interface GeoBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Where Geobasis NRW orthophotos are used (WGS84 degrees). The box is a rectangle around North
 *  Rhine-Westphalia, so it also covers slivers of neighbouring regions where the service answers
 *  with an empty tile; the server then falls back to EOX for that tile. It lies inside the layer
 *  bounding box the service publishes (5.6989 50.2651 9.6835 52.5704). Add a row to cover another
 *  region with open orthophotos. */
export const NRW_BOXES: readonly GeoBox[] = [{ west: 5.86, south: 50.32, east: 9.46, north: 52.53 }];

/** Lowest zoom of the NRW tile matrix: matrix 00 equals XYZ zoom 5. */
export const NRW_MIN_Z = 5;

export const SATELLITE_CREDIT_NRW = "Geobasis NRW";
/** The wording EOX requires, with its link. Leaflet shows attribution as HTML. */
export const SATELLITE_CREDIT_EOX =
  '<a href="https://cloudless.eox.at" target="_blank" rel="noopener">EOxCloudless https://cloudless.eox.at</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2017)';

/** The WGS84 footprint of a Web Mercator tile. */
export function tileBounds(z: number, x: number, y: number): GeoBox {
  const n = 2 ** z;
  const lon = (tx: number) => (tx / n) * 360 - 180;
  const lat = (ty: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return { west: lon(x), east: lon(x + 1), north: lat(y), south: lat(y + 1) };
}

/** True when the whole tile lies inside one of the NRW boxes. */
export function tileInNrw(z: number, x: number, y: number): boolean {
  if (z < NRW_MIN_Z) return false;
  const b = tileBounds(z, x, y);
  return NRW_BOXES.some((r) => b.west >= r.west && b.east <= r.east && b.south >= r.south && b.north <= r.north);
}

/** The credit for the imagery around a point, for the map's attribution line. */
export function satelliteCreditAt(lat: number, lng: number): string {
  const inside = NRW_BOXES.some((r) => lng >= r.west && lng <= r.east && lat >= r.south && lat <= r.north);
  return inside ? `${SATELLITE_CREDIT_NRW}, ${SATELLITE_CREDIT_EOX}` : SATELLITE_CREDIT_EOX;
}
