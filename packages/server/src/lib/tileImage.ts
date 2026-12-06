import { inflateSync } from "node:zlib";

/** A JPEG or PNG below this size is the "no imagery here" answer of a state service. Real 256 px
 *  aerial tiles measured 9 KB and up; the empty answers measured 334 B to 1.7 KB. */
export const BLANK_IMAGE_MAX_BYTES = 1800;

/** One exact colour on at least this share of a border tile's pixels is a fill, not imagery. */
export const FILL_SHARE_LIMIT = 0.25;

export type PngCoverage = "full" | "partial" | "empty" | "invalid";

const MAX_SIDE = 512;

function chunks(png: Buffer): Array<{ type: string; data: Buffer }> {
  const out: Array<{ type: string; data: Buffer }> = [];
  let p = 8;
  while (p + 12 <= png.length) {
    const len = png.readUInt32BE(p);
    const type = png.toString("latin1", p + 4, p + 8);
    if (p + 12 + len > png.length) break;
    out.push({ type, data: png.subarray(p + 8, p + 8 + len) });
    p += 12 + len;
    if (type === "IEND") break;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  colorType: number;
  depth: number;
  hasKey: boolean;
  /** Unfiltered pixel bytes, `bpp` per pixel, rows back to back. Null when the layout is not decoded. */
  pixels: Buffer | null;
  bpp: number;
}

/** Reads a PNG header and, for 8 or 16 bit layouts that are not interlaced, the unfiltered pixels. */
function decode(png: Buffer): Decoded | null {
  const parts = chunks(png);
  const ihdr = parts.find((c) => c.type === "IHDR")?.data;
  if (!ihdr || ihdr.length < 13) return null;
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const depth = ihdr[8]!;
  const colorType = ihdr[9]!;
  const interlace = ihdr[12]!;
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) return null;
  const hasKey = parts.some((c) => c.type === "tRNS");
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  const out = { width, height, colorType, depth, hasKey, pixels: null as Buffer | null, bpp: 0 };
  if (!channels || (depth !== 8 && depth !== 16) || (depth === 16 && colorType === 3) || interlace !== 0) return out;
  const bpp = channels * (depth / 8);
  const stride = width * bpp;
  const idat = Buffer.concat(parts.filter((c) => c.type === "IDAT").map((c) => c.data));
  const raw = inflateSync(idat, { maxOutputLength: (stride + 1) * height + 1 });
  if (raw.length < (stride + 1) * height) return null;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const filter = raw[at]!;
    const row = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[at + 1 + i]!;
      const a = i >= bpp ? pixels[row + i - bpp]! : 0;
      const b = y > 0 ? pixels[row - stride + i]! : 0;
      const c = y > 0 && i >= bpp ? pixels[row - stride + i - bpp]! : 0;
      let v: number;
      if (filter === 0) v = x;
      else if (filter === 1) v = x + a;
      else if (filter === 2) v = x + b;
      else if (filter === 3) v = x + ((a + b) >> 1);
      else if (filter === 4) v = x + paeth(a, b, c);
      else return null;
      pixels[row + i] = v & 0xff;
    }
  }
  return { ...out, pixels, bpp };
}

/** How much of a PNG tile is covered, read from its alpha channel: `empty` when every pixel is
 *  fully transparent, `full` when none is, `partial` otherwise. Only the layouts a WMS sends are
 *  decoded (8 or 16 bit, not interlaced); a PNG with a palette or a colour key that marks
 *  transparency counts as `partial`, so it is never used as a tile; broken data is `invalid`. */
export function pngCoverage(png: Buffer): PngCoverage {
  try {
    const d = decode(png);
    if (!d) return "invalid";
    const { colorType, depth } = d;
    if (colorType === 0 || colorType === 2 || colorType === 3) return d.hasKey ? "partial" : "full";
    if ((colorType !== 4 && colorType !== 6) || !d.pixels) return "partial";
    const bytes = depth / 8;
    const alphaAt = (colorType === 6 ? 3 : 1) * bytes;
    let transparent = 0;
    let opaque = 0;
    for (let px = 0; px < d.width * d.height; px++) {
      const hi = d.pixels[px * d.bpp + alphaAt]!;
      const lo = bytes === 2 ? d.pixels[px * d.bpp + alphaAt + 1]! : 0;
      if (hi === 0 && lo === 0) transparent++;
      else if (hi === 0xff && (bytes === 1 || lo === 0xff)) opaque++;
    }
    const total = d.width * d.height;
    if (transparent === total) return "empty";
    return opaque === total ? "full" : "partial";
  } catch {
    return "invalid";
  }
}

/** The share of pixels (0 to 1) that have the most common exact colour. 0 when the layout is not
 *  decoded. A service that fills ground it does not cover with one opaque colour shows up here. */
export function pngDominantShare(png: Buffer): number {
  try {
    const d = decode(png);
    if (!d?.pixels) return 0;
    const counts = new Map<string, number>();
    let best = 0;
    for (let px = 0; px < d.width * d.height; px++) {
      const key = d.pixels.toString("latin1", px * d.bpp, (px + 1) * d.bpp);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      if (n > best) best = n;
    }
    return best / (d.width * d.height);
  } catch {
    return 0;
  }
}

export type StateTileVerdict = "good" | "blank" | "partial";

/** Whether a state service answer can be used as a tile. A small image is the service's empty
 *  answer. A PNG from a border request must be opaque everywhere and have no fill: a tile that is
 *  partly empty would leave a hole in the map, so it counts as `partial` and the neighbour is asked
 *  next. A JPEG cannot be checked for a fill without a decoder, and is accepted. */
export function judgeStateTile(body: Buffer, contentType: "image/png" | "image/jpeg", border = false): StateTileVerdict {
  if (body.length < BLANK_IMAGE_MAX_BYTES) return "blank";
  if (contentType === "image/jpeg") return "good";
  const coverage = pngCoverage(body);
  if (coverage === "partial") return "partial";
  if (coverage !== "full") return "blank";
  return border && pngDominantShare(body) >= FILL_SHARE_LIMIT ? "partial" : "good";
}
