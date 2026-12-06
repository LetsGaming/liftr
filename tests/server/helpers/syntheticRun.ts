import { FitBaseType, FitEncoder } from "fit-file-parser/encoder";
import { fitFile } from "./fitFile.js";

/** Synthetic runs: every byte is generated here, no recording of a real person or device. */
export const RUN_START = Date.UTC(2026, 5, 1, 7, 0, 0);
const SEMICIRCLES_PER_DEGREE = 2 ** 31 / 180;

export interface SyntheticPoint {
  t: number;
  lat: number;
  lon: number;
  altitude: number;
  hr: number;
  cadence: number;
  /** Metres. */
  distance: number;
}

export function syntheticTrack(count: number): SyntheticPoint[] {
  const points: SyntheticPoint[] = [];
  let distance = 0;
  for (let i = 0; i < count; i++) {
    distance += 2.8 + 0.4 * Math.sin(i / 50);
    points.push({
      t: RUN_START + i * 1000,
      lat: 47.37 + 0.0004 * Math.sin(i / 300) + i * 0.0000015,
      lon: 8.54 + 0.0005 * Math.cos(i / 250) + i * 0.0000022,
      altitude: 410 + 12 * Math.sin(i / 400),
      hr: 120 + (i % 40),
      cadence: 80 + (i % 5),
      distance: Math.round(distance * 100) / 100,
    });
  }
  return points;
}

const field = (number: number, size: number, baseType: FitBaseType, value: number) => ({ number, size, baseType, value });
const fitTime = (ms: number) => FitEncoder.toFitTimestamp(new Date(ms));

export interface SyntheticRunOptions {
  /** Leave the position out of records before this index, as before a GPS lock. */
  firstFixAt?: number;
  /** Write the plain altitude field instead of the enhanced one. */
  plainAltitude?: boolean;
}

/** An activity file: file id, one record per point, a lap, a session and an activity message. */
export function syntheticRun(points: SyntheticPoint[], { firstFixAt = 0, plainAltitude = false }: SyntheticRunOptions = {}): Buffer {
  const encoder = new FitEncoder();
  encoder.writeMessage(0, [field(0, 1, FitBaseType.Enum, 4), field(1, 2, FitBaseType.Uint16, 255), field(4, 4, FitBaseType.Uint32, fitTime(RUN_START))]);
  points.forEach((p, i) => {
    const fields = [field(253, 4, FitBaseType.Uint32, fitTime(p.t))];
    if (i >= firstFixAt) {
      fields.push(
        field(0, 4, FitBaseType.Sint32, Math.round(p.lat * SEMICIRCLES_PER_DEGREE)),
        field(1, 4, FitBaseType.Sint32, Math.round(p.lon * SEMICIRCLES_PER_DEGREE)),
      );
    }
    fields.push(field(3, 1, FitBaseType.Uint8, p.hr), field(4, 1, FitBaseType.Uint8, p.cadence), field(5, 4, FitBaseType.Uint32, Math.round(p.distance * 100)));
    // Altitude is scaled by 5 with an offset of 500 m.
    const scaledAltitude = Math.round((p.altitude + 500) * 5);
    fields.push(plainAltitude ? field(2, 2, FitBaseType.Uint16, scaledAltitude) : field(78, 4, FitBaseType.Uint32, scaledAltitude));
    encoder.writeMessage(20, fields);
  });
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const summary = [
    field(253, 4, FitBaseType.Uint32, fitTime(last.t)),
    field(2, 4, FitBaseType.Uint32, fitTime(first.t)),
    field(7, 4, FitBaseType.Uint32, last.t - first.t),
    field(9, 4, FitBaseType.Uint32, Math.round(last.distance * 100)),
  ];
  encoder.writeMessage(19, summary, 1);
  encoder.writeMessage(18, [...summary, field(5, 1, FitBaseType.Enum, 1)], 2);
  encoder.writeMessage(34, [field(253, 4, FitBaseType.Uint32, fitTime(last.t)), field(1, 2, FitBaseType.Uint16, 1)], 3);
  return Buffer.from(encoder.close());
}

const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const i32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(Math.round(value * SEMICIRCLES_PER_DEGREE));
  return bytes;
};
const UINT8 = 0x02;
const UINT32 = 0x86;
const SINT32 = 0x85;
const STRING = 0x07;
const BYTE = 0x0d;

/** Records that carry a developer field (a "Power" value from an app) next to position and time. */
export function syntheticRunWithDeveloperField(points: SyntheticPoint[]): Buffer {
  const developerDataId = [
    Buffer.from([0x40, 0, 0, 207, 0, 2, 3, 1, UINT8, 1, 16, BYTE]),
    Buffer.concat([Buffer.from([0]), Buffer.from([0]), Buffer.alloc(16, 1)]),
  ];
  const fieldDescription = [
    Buffer.from([0x41, 0, 0, 206, 0, 5, 0, 1, UINT8, 1, 1, UINT8, 2, 1, UINT8, 3, 8, STRING, 8, 4, STRING]),
    Buffer.concat([Buffer.from([1, 0, 0, 2]), Buffer.from("Power\0\0\0"), Buffer.from("W\0\0\0")]),
  ];
  // A developer field definition is (field number, size, developer data index).
  const definition = Buffer.from([0x62, 0, 0, 20, 0, 3, 253, 4, UINT32, 0, 4, SINT32, 1, 4, SINT32, 1, 0, 1, 0]);
  const data = points.map((p) => Buffer.concat([Buffer.from([2]), u32(fitTime(p.t)), i32(p.lat), i32(p.lon), Buffer.from([200])]));
  return fitFile(...developerDataId, ...fieldDescription, definition, ...data);
}

/** Two records with a full timestamp, then `count` records whose time is the 5-bit offset of a
 *  compressed timestamp header. */
export function syntheticRunWithCompressedTimestamps(count: number): { file: Buffer; times: number[] } {
  // The reference time has zero in its five low bits, so offsets 1 to 31 count up from it.
  const reference = Math.floor(fitTime(RUN_START) / 32) * 32;
  const full = Buffer.from([0x40, 0, 0, 20, 0, 3, 253, 4, UINT32, 0, 4, SINT32, 1, 4, SINT32]);
  const compressed = Buffer.from([0x41, 0, 0, 20, 0, 2, 0, 4, SINT32, 1, 4, SINT32]);
  const records = [Buffer.concat([Buffer.from([0]), u32(reference), i32(47.37), i32(8.54)])];
  const times = [reference];
  for (let i = 1; i <= count; i++) {
    // Data header: 1, local message type 1 in bits 5 and 6, time offset in bits 0 to 4.
    records.push(Buffer.concat([Buffer.from([0x80 | (1 << 5) | i]), i32(47.37 + i * 0.0001), i32(8.54)]));
    times.push(reference + i);
  }
  const fitEpoch = Date.UTC(1989, 11, 31);
  return { file: fitFile(full, records[0]!, compressed, ...records.slice(1)), times: times.map((t) => fitEpoch + t * 1000) };
}
