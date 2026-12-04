import { RUN_LIMITS } from "@liftr/shared";
import { describe, expect, it } from "vitest";
import { RunParseError, ServerBusyError } from "~server/lib/errors.js";
import { PARSE_LIMITS, parseRunFile } from "~server/lib/parseRunFile.js";
import { emptyRecordsFit } from "../helpers/fitFile.js";

const trkpt = '<trkpt lat="52.5" lon="13.4"><ele>34</ele><time>2026-01-01T10:00:00Z</time></trkpt>';
const gpx = (points: string) => Buffer.from(`<gpx><trk><trkseg>${points}</trkseg></trk></gpx>`);

describe("parseRunFile", () => {
  it("returns the points that the worker parsed", async () => {
    const points = await parseRunFile("gpx", gpx(trkpt));

    expect(points).toEqual([{ t: Date.parse("2026-01-01T10:00:00Z"), lat: 52.5, lon: 13.4, ele: 34 }]);
  });

  it("passes the parser's own message on", async () => {
    await expect(parseRunFile("fit", Buffer.from("no fit file"))).rejects.toEqual(new RunParseError("not a valid FIT file"));
  });

  it("parses a file at the point cap within the default limits", async () => {
    const points = await parseRunFile("gpx", gpx(trkpt.repeat(RUN_LIMITS.pointsMax)));

    expect(points).toHaveLength(RUN_LIMITS.pointsMax);
  }, 60_000);

  it("rejects a file that needs more memory than the limit, and stays responsive", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      const limits = { ...PARSE_LIMITS, maxOldGenerationSizeMb: 64 };
      await expect(parseRunFile("fit", emptyRecordsFit(3_000_000), limits)).rejects.toEqual(
        new RunParseError("file_too_complex"),
      );
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(3);
  }, 60_000);

  it("rejects a file that needs more time than the limit", async () => {
    const limits = { ...PARSE_LIMITS, timeoutMs: 1 };

    await expect(parseRunFile("gpx", gpx(trkpt), limits)).rejects.toEqual(new RunParseError("file_too_complex"));
  });

  it("refuses a file when too many wait, and accepts one again afterwards", async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => parseRunFile("gpx", gpx(trkpt))));

    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(3);
    for (const result of refused) expect(result.reason).toBeInstanceOf(ServerBusyError);
    await expect(parseRunFile("gpx", gpx(trkpt))).resolves.toHaveLength(1);
  }, 60_000);
});
