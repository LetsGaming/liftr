export interface GeoBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** The WGS84 footprint of a Web Mercator tile. */
export function tileBounds(z: number, x: number, y: number): GeoBox {
  const n = 2 ** z;
  const lon = (tx: number) => (tx / n) * 360 - 180;
  const lat = (ty: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  return { west: lon(x), east: lon(x + 1), north: lat(y), south: lat(y + 1) };
}

export function boxContains(box: GeoBox, lat: number, lng: number): boolean {
  return lng >= box.west && lng <= box.east && lat >= box.south && lat <= box.north;
}

export interface LatLng {
  lat: number;
  lng: number;
}

export function tileCenter(z: number, x: number, y: number): LatLng {
  const b = tileBounds(z, x, y);
  return { lat: (b.north + b.south) / 2, lng: (b.west + b.east) / 2 };
}

/** The Web Mercator extent of a tile as `[minX, minY, maxX, maxY]` in metres (EPSG:3857). */
export function mercatorBbox(z: number, x: number, y: number): [number, number, number, number] {
  const size = 40075016.6856 / 2 ** z;
  const origin = -20037508.342789;
  return [origin + x * size, origin + (2 ** z - y - 1) * size, origin + (x + 1) * size, origin + (2 ** z - y) * size];
}
