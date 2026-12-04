import { describe, expect, it } from "vitest";
import { parseFit } from "~server/fit.js";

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

/** One record message whose altitude, heart rate and cadence are declared as float32, which lets a
 *  file carry Infinity. */
function fitWithFloatRecord(value: number): Buffer {
  const [uint32, sint32, float32] = [0x86, 0x85, 0x88];
  const fields = [
    [253, 4, uint32],
    [0, 4, sint32],
    [1, 4, sint32],
    [78, 4, float32],
    [3, 4, float32],
    [4, 4, float32],
  ];
  const definition = Buffer.from([0x40, 0, 0, 20, 0, fields.length, ...fields.flat()]);
  const data = Buffer.alloc(25);
  data.writeUInt32LE(1_000_000_000, 1);
  data.writeInt32LE(626_000_000, 5);
  data.writeInt32LE(159_000_000, 9);
  for (const offset of [13, 17, 21]) data.writeFloatLE(value, offset);

  const header = Buffer.from([12, 0x20, 0, 0, 0, 0, 0, 0, 0x2e, 0x46, 0x49, 0x54]);
  header.writeUInt32LE(definition.length + data.length, 4);
  const body = Buffer.concat([header, definition, data]);
  const crc = Buffer.alloc(2);
  crc.writeUInt16LE(fitCrc(body));
  return Buffer.concat([body, crc]);
}

describe("parseFit", () => {
  it("keeps finite altitude, heart rate and cadence", () => {
    const [point] = parseFit(fitWithFloatRecord(100));

    expect([point!.ele, point!.hr, point!.cadence].every((v) => Number.isFinite(v))).toBe(true);
  });

  it("drops non-finite altitude, heart rate and cadence", () => {
    const [point] = parseFit(fitWithFloatRecord(Infinity));

    expect(point).toMatchObject({ ele: undefined, hr: undefined, cadence: undefined });
  });
});
