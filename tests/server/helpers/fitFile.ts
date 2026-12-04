function fitCrc(bytes: Buffer): number {
  const table = [
    0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401, 0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01,
    0x8801, 0x4400,
  ];
  let crc = 0;
  for (const byte of bytes) {
    for (const nibble of [byte & 0xf, byte >> 4]) {
      const tmp = table[crc & 0xf]!;
      crc = ((crc >> 4) & 0x0fff) ^ tmp ^ table[nibble]!;
    }
  }
  return crc;
}

/** Wraps raw definition and data records in a FIT header and CRC. */
export function fitFile(...records: Buffer[]): Buffer {
  const content = Buffer.concat(records);
  const header = Buffer.from([12, 0x20, 0, 0, 0, 0, 0, 0, 0x2e, 0x46, 0x49, 0x54]);
  header.writeUInt32LE(content.length, 4);
  const body = Buffer.concat([header, content]);
  const crc = Buffer.alloc(2);
  crc.writeUInt16LE(fitCrc(body));
  return Buffer.concat([body, crc]);
}

/** A valid file of `messages` one-byte record messages without fields: far more objects than its
 *  size suggests. */
export function emptyRecordsFit(messages: number): Buffer {
  return fitFile(Buffer.from([0x40, 0, 0, 20, 0, 0]), Buffer.alloc(messages));
}

/** A valid file whose messages each declare 255 empty fields, which takes the decoder very long. */
export function slowFit(messages: number): Buffer {
  const fields = Array.from({ length: 255 }, () => [3, 0, 2]).flat();
  return fitFile(Buffer.from([0x40, 0, 0, 20, 0, 255, ...fields]), Buffer.alloc(messages));
}
