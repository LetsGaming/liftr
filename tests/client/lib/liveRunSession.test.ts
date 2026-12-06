import { describe, expect, it } from "vitest";
import { trackDistanceM } from "~client/lib/liveRunSession";

const M_PER_DEG = 111_195;
const fix = (seconds: number, meters: number) => ({
  t: new Date(1_700_000_000_000 + seconds * 1000).toISOString(),
  lat: 52.5 + meters / M_PER_DEG,
  lon: 13.4,
});

describe("trackDistanceM", () => {
  it("counts a track that is sampled every 15 s", () => {
    const points = Array.from({ length: 41 }, (_, i) => fix(i * 15, i * 45));
    expect(trackDistanceM(points)).toBeCloseTo(1800, -1);
  });

  it("does not count a live pause followed by a walk elsewhere", () => {
    // 60 s of running, 20 min pause, then 5 km away.
    const points = [fix(0, 0), fix(30, 90), fix(60, 180), fix(1260, 5180), fix(1290, 5270)];
    expect(trackDistanceM(points)).toBeCloseTo(270, -1);
  });

  it("does not count a standing pause", () => {
    const points = [fix(0, 0), fix(30, 90), fix(150, 91), fix(180, 181)];
    expect(trackDistanceM(points)).toBeCloseTo(181, -1);
  });
});
