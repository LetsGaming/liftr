/**
 * Minimal ZIP writer, no dependency. `buildZip` stores entries as they are; `zipStream` deflates
 * them while streaming. Produces a spec-valid archive (local file headers + central directory +
 * EOCD) that any standard unzip tool reads correctly.
 */
import { Readable, pipeline } from "node:stream";
import { createDeflateRaw } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Update(state: number, buf: Buffer): number {
  let crc = state;
  for (const byte of buf) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return crc;
}

function crc32(buf: Buffer): number {
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}

/** Plain ZIP has 32-bit sizes and offsets and a 16-bit entry count; there is no ZIP64 here. */
export const ZIP_MAX_ENTRIES = 65535;
export const ZIP_MAX_BYTES = 0xffffffff;

export interface ZipStreamEntry {
  name: string;
  chunks: AsyncIterable<Buffer> | Iterable<Buffer>;
}

/**
 * Streaming variant of `buildZip`, with every entry deflated: yields the archive piece by piece, so memory use is bounded by
 * the largest chunk and the (small) per-entry directory record, not by the archive size. Each
 * entry is written with a data descriptor (flag bit 3) because its size and CRC are only known
 * after its data has gone out. The entry source is lazy: the next entry is not created before
 * the previous one is finished. Throws when a limit of plain ZIP is passed, which aborts the
 * stream and so never ends in an archive that looks complete.
 */
export async function* zipStream(
  entries: AsyncIterable<ZipStreamEntry> | Iterable<ZipStreamEntry>,
  maxEntries = ZIP_MAX_ENTRIES,
): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;

  for await (const entry of entries) {
    if (++count > maxEntries) throw new Error("zip: too many entries");
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const entryOffset = offset;

    // Flags: bit 3 = sizes/CRC follow in a data descriptor, bit 11 = name is UTF-8.
    const flags = 0x0808;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    const head = Buffer.concat([localHeader, nameBuf]);
    offset += head.length;
    yield head;

    // Each entry is deflated as its own raw stream. The input is counted on its way in, the
    // output on its way out; neither is ever held whole.
    let crc = 0xffffffff;
    let size = 0;
    const source = Readable.from(
      (async function* () {
        for await (const chunk of entry.chunks) {
          if (chunk.length === 0) continue;
          crc = crc32Update(crc, chunk);
          size += chunk.length;
          if (size > ZIP_MAX_BYTES) throw new Error("zip: entry too large");
          yield chunk;
        }
      })(),
    );
    const deflate = createDeflateRaw({ level: 6 });
    pipeline(source, deflate, () => {});
    let compressedSize = 0;
    for await (const chunk of deflate as AsyncIterable<Buffer>) {
      compressedSize += chunk.length;
      offset += chunk.length;
      if (offset > ZIP_MAX_BYTES) throw new Error("zip: archive too large");
      yield chunk;
    }
    crc = (crc ^ 0xffffffff) >>> 0;

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(size, 12);
    offset += descriptor.length;
    yield descriptor;

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(flags, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressedSize, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(nameBuf.length, 28);
    header.writeUInt32LE(entryOffset, 42);
    central.push(header, nameBuf);
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  if (offset + centralBuf.length > ZIP_MAX_BYTES) throw new Error("zip: archive too large");
  yield centralBuf;
  yield eocd;
}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export function buildZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const crc = crc32(entry.data);
    const size = entry.data.length;

    // Local file header (PK\x03\x04): signature, version-needed, flags, method (0 = store),
    // mod time/date (left zeroed: no tool cares for this export), crc-32, compressed/uncompressed
    // size (equal since we don't compress), name length, extra-field length.
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, entry.data);

    // Central directory header (PK\x01\x02): same fields as the local header plus
    // version-made-by, comment length, disk number, internal/external attributes, and this
    // entry's offset from the start of the archive (needed since the central directory is
    // written after all entries, so readers can jump straight to each one).
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + size;
  }

  const centralStart = offset;
  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);

  // End Of Central Directory record (PK\x05\x06): signature, disk numbers, entry counts (this
  // disk / total), central directory size and start offset, comment length.
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}
