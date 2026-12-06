import { inflateSync } from "node:zlib";

/** A JPEG or PNG below this size is the "no imagery here" answer of a state service. Real 256 px
 *  aerial tiles measured 9 KB and up; the empty answers measured 334 B to 1.7 KB. */
export const BLANK_IMAGE_MAX_BYTES = 1800;

export type PngCoverage = "full" | "partial" | "empty" | "invalid";

const MAX_SIDE = 1024;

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

/** How much of a PNG tile is covered, read from its alpha channel: `empty` when every pixel is
 *  fully transparent, `full` when none is, `partial` otherwise. Only the layouts a WMS sends are
 *  decoded (8 or 16 bit, not interlaced); a PNG with a palette or a colour key that marks
 *  transparency counts as `partial`, so it is never used as a tile; broken data is `invalid`. */
export function pngCoverage(png: Buffer): PngCoverage {
  try {
    const parts = chunks(png);
    const ihdr = parts.find((c) => c.type === "IHDR")?.data;
    if (!ihdr || ihdr.length < 13) return "invalid";
    const width = ihdr.readUInt32BE(0);
    const height = ihdr.readUInt32BE(4);
    const depth = ihdr[8]!;
    const colorType = ihdr[9]!;
    const interlace = ihdr[12]!;
    if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) return "invalid";
    const hasKey = parts.some((c) => c.type === "tRNS");
    if (colorType === 0 || colorType === 2 || colorType === 3) return hasKey ? "partial" : "full";
    if ((colorType !== 4 && colorType !== 6) || (depth !== 8 && depth !== 16) || interlace !== 0) return "partial";
    const bytes = depth / 8;
    const bpp = (colorType === 6 ? 4 : 2) * bytes;
    const stride = width * bpp;
    const idat = Buffer.concat(parts.filter((c) => c.type === "IDAT").map((c) => c.data));
    const raw = inflateSync(idat, { maxOutputLength: (stride + 1) * height + 1 });
    if (raw.length < (stride + 1) * height) return "invalid";
    const prev = Buffer.alloc(stride);
    const row = Buffer.alloc(stride);
    let transparent = 0;
    let opaque = 0;
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      const filter = raw[at]!;
      for (let i = 0; i < stride; i++) {
        const x = raw[at + 1 + i]!;
        const a = i >= bpp ? row[i - bpp]! : 0;
        const b = prev[i]!;
        const c = i >= bpp ? prev[i - bpp]! : 0;
        let v: number;
        if (filter === 0) v = x;
        else if (filter === 1) v = x + a;
        else if (filter === 2) v = x + b;
        else if (filter === 3) v = x + ((a + b) >> 1);
        else if (filter === 4) v = x + paeth(a, b, c);
        else return "invalid";
        row[i] = v & 0xff;
      }
      const alphaAt = (colorType === 6 ? 3 : 1) * bytes;
      for (let px = 0; px < width; px++) {
        const hi = row[px * bpp + alphaAt]!;
        const lo = bytes === 2 ? row[px * bpp + alphaAt + 1]! : 0;
        if (hi === 0 && lo === 0) transparent++;
        else if (hi === 0xff && (bytes === 1 || lo === 0xff)) opaque++;
      }
      row.copy(prev);
    }
    const total = width * height;
    if (transparent === total) return "empty";
    if (opaque === total) return "full";
    return "partial";
  } catch {
    return "invalid";
  }
}

export type StateTileVerdict = "good" | "blank" | "partial";

/** Whether a state service answer can be used as a tile. A small image is the service's empty
 *  answer. A PNG from a border request must be opaque everywhere: a tile that is partly empty
 *  would leave a hole in the map, so it counts as `partial` and the neighbour is asked next. */
export function judgeStateTile(body: Buffer, contentType: "image/png" | "image/jpeg"): StateTileVerdict {
  if (body.length < BLANK_IMAGE_MAX_BYTES) return "blank";
  if (contentType === "image/jpeg") return "good";
  const coverage = pngCoverage(body);
  if (coverage === "full") return "good";
  return coverage === "partial" ? "partial" : "blank";
}
