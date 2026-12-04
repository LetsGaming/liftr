import { RUN_LIMITS } from "@liftr/shared";
import { describe, expect, it } from "vitest";
import { parseFit } from "~server/fit.js";
import { fitFile } from "./helpers/fitFile.js";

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
  it("keeps finite altitude, heart rate and cadence", () => {
    const [point] = parseFit(fitWithFloatRecord(100));

    expect([point!.ele, point!.hr, point!.cadence].every((v) => Number.isFinite(v))).toBe(true);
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
