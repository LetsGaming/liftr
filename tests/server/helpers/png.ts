import { crc32, deflateSync } from "node:zlib";

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** Pseudo random but repeatable colour bytes, so the file does not compress to nothing. */
function noise(seed: number): () => number {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) >> 8) & 0xff;
}

export interface PngOptions {
  size?: number;
  /** 6 = RGBA, 2 = RGB, 3 = palette, 4 = grey and alpha. */
  colorType?: 6 | 2 | 3 | 4;
  /** Alpha of a pixel, 0 to 255, for colour types 6 and 4. */
  alpha?: (x: number, y: number) => number;
  /** Filter byte of every row: 0 none, 1 sub, 2 up, 3 average, 4 paeth. */
  filter?: 0 | 1 | 2 | 3 | 4;
  withTrns?: boolean;
  /** Pixels for which this returns true are one exact colour (an opaque fill). */
  solid?: (x: number, y: number) => boolean;
}

/** A small valid PNG. For filters other than 0 the rows are filtered for real, so the decoder's
 *  reconstruction is tested against a true encoder. */
export function makePng(opts: PngOptions = {}): Buffer {
  const size = opts.size ?? 64;
  const colorType = opts.colorType ?? 6;
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const filter = opts.filter ?? 0;
  const rand = noise(7);
  const rows: Buffer[] = [];
  const pixels: number[][] = [];
  for (let y = 0; y < size; y++) {
    const row = new Array<number>(size * channels);
    for (let x = 0; x < size; x++) {
      for (let c = 0; c < channels; c++) row[x * channels + c] = rand();
      if (opts.solid?.(x, y)) for (let c = 0; c < Math.min(channels, 3); c++) row[x * channels + c] = 255;
      if (colorType === 6) row[x * 4 + 3] = opts.alpha ? opts.alpha(x, y) : 255;
      if (colorType === 4) row[x * 2 + 1] = opts.alpha ? opts.alpha(x, y) : 255;
    }
    pixels.push(row);
  }
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < size; y++) {
    const out = Buffer.alloc(1 + size * channels);
    out[0] = filter;
    for (let i = 0; i < size * channels; i++) {
      const a = i >= channels ? pixels[y]![i - channels]! : 0;
      const b = y > 0 ? pixels[y - 1]![i]! : 0;
      const c = y > 0 && i >= channels ? pixels[y - 1]![i - channels]! : 0;
      const raw = pixels[y]![i]!;
      const pred = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
      out[1 + i] = (raw - pred) & 0xff;
    }
    rows.push(out);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr)];
  if (colorType === 3) parts.push(chunk("PLTE", Buffer.alloc(768, 9)));
  if (opts.withTrns) parts.push(chunk("tRNS", Buffer.from([0])));
  parts.push(chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}
