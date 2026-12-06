import { RUN_LIMITS } from "@liftr/shared";
import { describe, expect, it } from "vitest";
import { parseFit } from "~server/fit.js";
import { fitFile } from "./helpers/fitFile.js";
import {
  syntheticRun,
  syntheticRunWithCompressedTimestamps,
  syntheticRunWithDeveloperField,
  syntheticTrack,
} from "./helpers/syntheticRun.js";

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

  return fitFile(definition, data);
}

/** `count` copies of one timestamped record whose position is declared as the given base type. */
function fitWithPositions(count: number, type: "sint32" | "float32", lat: number, lon: number): Buffer {
  const [uint32, base] = [0x86, type === "sint32" ? 0x85 : 0x88];
  const fields = [
    [253, 4, uint32],
    [0, 4, base],
    [1, 4, base],
  ];
  const definition = Buffer.from([0x40, 0, 0, 20, 0, fields.length, ...fields.flat()]);
  const data = Buffer.alloc(13);
  data.writeUInt32LE(1_000_000_000, 1);
  if (type === "sint32") {
    data.writeInt32LE(lat, 5);
    data.writeInt32LE(lon, 9);
  } else {
    data.writeFloatLE(lat, 5);
    data.writeFloatLE(lon, 9);
  }
  return fitFile(definition, Buffer.alloc(count * data.length, data));
}

describe("parseFit", () => {
  it("ignores altitude, heart rate and cadence declared with a base type the profile does not use", () => {
    const [point] = parseFit(fitWithFloatRecord(100));

    expect(point).toMatchObject({ ele: undefined, hr: undefined, cadence: undefined });
  });

  it("drops non-finite altitude, heart rate and cadence", () => {
    const [point] = parseFit(fitWithFloatRecord(Infinity));

    expect(point).toMatchObject({ ele: undefined, hr: undefined, cadence: undefined });
  });

  it("skips records with a non-finite position", () => {
    for (const [lat, lon] of [
      [Infinity, 159_000_000],
      [626_000_000, -Infinity],
    ] as const) {
      expect(() => parseFit(fitWithPositions(1, "float32", lat, lon))).toThrow("no GPS-tagged records");
    }
  });

  it("accepts a file at the point cap", () => {
    const file = fitWithPositions(RUN_LIMITS.pointsMax, "sint32", 626_000_000, 159_000_000);

    expect(parseFit(file)).toHaveLength(RUN_LIMITS.pointsMax);
  });

  it("rejects a file over the point cap", () => {
    const file = fitWithPositions(RUN_LIMITS.pointsMax + 1, "sint32", 626_000_000, 159_000_000);

    expect(() => parseFit(file)).toThrow("more than 100000 track points");
  });
});

describe("parseFit on synthetic runs", () => {
  const track = syntheticTrack(3000);

  it("returns every record with time, position in degrees, altitude, heart rate and cadence", () => {
    const points = parseFit(syntheticRun(track));

    expect(points).toHaveLength(track.length);
    expect(points[0]!.t).toBe(track[0]!.t);
    expect(points.at(-1)!.t).toBe(track.at(-1)!.t);
    points.forEach((point, i) => {
      const expected = track[i]!;
      expect(point.lat).toBeCloseTo(expected.lat, 6);
      expect(point.lon).toBeCloseTo(expected.lon, 6);
      expect(Math.abs(point.ele! - expected.altitude)).toBeLessThanOrEqual(0.1 + 1e-9);
      expect(point.hr).toBe(expected.hr);
      expect(point.cadence).toBe(expected.cadence);
    });
  });

  it("reads the plain altitude field when there is no enhanced one", () => {
    const [point] = parseFit(syntheticRun(track.slice(0, 5), { plainAltitude: true }));

    expect(Math.abs(point!.ele! - track[0]!.altitude)).toBeLessThanOrEqual(0.1 + 1e-9);
  });

  it("skips the records before the first position fix", () => {
    const points = parseFit(syntheticRun(track.slice(0, 100), { firstFixAt: 30 }));

    expect(points).toHaveLength(70);
    expect(points[0]!.t).toBe(track[30]!.t);
  });

  it("reads records that carry a developer field", () => {
    const points = parseFit(syntheticRunWithDeveloperField(track.slice(0, 20)));

    expect(points).toHaveLength(20);
    expect(points[7]!.lat).toBeCloseTo(track[7]!.lat, 6);
    expect(points[7]!.t).toBe(track[7]!.t);
  });

  it("reads records with a compressed timestamp", () => {
    const { file, times } = syntheticRunWithCompressedTimestamps(10);

    expect(parseFit(file).map((point) => point.t)).toEqual(times);
  });

  it("reads files that were written back to back", () => {
    const first = syntheticRun(track.slice(0, 40));
    const second = syntheticRun(track.slice(40, 90));

    const points = parseFit(Buffer.concat([first, second]));

    expect(points.map((point) => point.t)).toEqual(track.slice(0, 90).map((point) => point.t));
  });

  it("rejects an indoor run without positions", () => {
    expect(() => parseFit(syntheticRun(track.slice(0, 50), { firstFixAt: 50 }))).toThrow("no GPS-tagged records found in FIT file");
  });

  it("rejects a truncated file", () => {
    const file = syntheticRun(track);

    expect(() => parseFit(file.subarray(0, Math.floor(file.length * 0.6)))).toThrow("FIT file failed CRC integrity check");
  });

  it("rejects a file with a wrong checksum", () => {
    const file = Buffer.from(syntheticRun(track));
    file[file.length - 1] = file[file.length - 1]! ^ 0xff;

    expect(() => parseFit(file)).toThrow("FIT file failed CRC integrity check");
  });

  it("rejects a changed byte in the data", () => {
    const file = Buffer.from(syntheticRun(track));
    file[200] = file[200]! ^ 0x55;

    expect(() => parseFit(file)).toThrow("FIT file failed CRC integrity check");
  });

  it("rejects bytes that are not a FIT file", () => {
    expect(() => parseFit(Buffer.from("not a real fit file at all"))).toThrow("not a valid FIT file");
    expect(() => parseFit(Buffer.from("<?xml version='1.0'?><gpx></gpx>"))).toThrow("not a valid FIT file");
  });

  it("rejects an empty file", () => {
    expect(() => parseFit(Buffer.alloc(0))).toThrow("not a valid FIT file");
  });
});
