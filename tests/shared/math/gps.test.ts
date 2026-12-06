import { describe, expect, it } from "vitest";
import { haversineM, summarizeRun, elevationGainFrom, pathDistanceM, type RunPoint } from "@liftr/shared";

describe("haversineM", () => {
  it("returns ~0 for identical points", () => {
    expect(haversineM({ lat: 52.52, lon: 13.4 }, { lat: 52.52, lon: 13.4 })).toBeCloseTo(0, 3);
  });
  it("returns a plausible distance for a known 1-degree-lat delta (~111km)", () => {
    const d = haversineM({ lat: 0, lon: 0 }, { lat: 1, lon: 0 });
    expect(d).toBeGreaterThan(110_000);
    expect(d).toBeLessThan(112_000);
  });
});

function fixtureRun(): RunPoint[] {
  const points: RunPoint[] = [];
  const start = Date.now();
  // ~1km straight line north over 5 minutes, 1 point/sec, with HR present
  for (let i = 0; i < 300; i++) {
    points.push({ t: start + i * 1000, lat: 52.5 + i * 0.00003, lon: 13.4, hr: 140 + (i % 10) });
  }
  return points;
}

describe("summarizeRun", () => {
  it("computes distance/duration/pace/hr for a clean fixture run", () => {
    const s = summarizeRun(fixtureRun());
    expect(s.distanceM).toBeGreaterThan(900);
    expect(s.distanceM).toBeLessThan(1100);
    expect(s.durationS).toBeCloseTo(299, 0);
    expect(s.avgPaceSPerKm).not.toBeNull();
    expect(s.avgHr).toBeGreaterThan(130);
  });

  it("excludes a pause gap from distance and duration", () => {
    const points = fixtureRun();
    // splice a 60s pause with no movement into the middle
    const spliced = [
      ...points.slice(0, 150),
      ...points.slice(150).map((p) => ({ ...p, t: p.t + 60_000 })),
    ];
    const withGap = summarizeRun(spliced);
    const clean = summarizeRun(points);
    // the paused interval itself (1s of "normal" time in the clean run) is dropped entirely,
    // not just the 60s gap, so duration comes in a hair under clean's: that's the point of
    // the pause-gap rule (audit §5), not a bug: don't count "in transit through the gap" time.
    expect(withGap.durationS).toBeLessThanOrEqual(clean.durationS);
    expect(clean.durationS - withGap.durationS).toBeLessThan(2);
  });

  it("a 15 s sampled track keeps its distance", () => {
    // 30 minutes at 3 m/s, due north: ~5400 m whatever the sampling interval.
    const track = (stepS: number): RunPoint[] =>
      Array.from({ length: 1800 / stepS + 1 }, (_, i) => ({
        t: 1_700_000_000_000 + i * stepS * 1000,
        lat: 52.5 + (i * stepS * 3) / 111_195,
        lon: 13.4,
      }));
    const dense = summarizeRun(track(1));
    const sparse = summarizeRun(track(15));
    expect(dense.distanceM).toBeGreaterThan(5300);
    expect(sparse.distanceM).toBeGreaterThan(dense.distanceM * 0.98);
    expect(sparse.distanceM).toBeLessThan(dense.distanceM * 1.02);
    expect(sparse.durationS).toBeCloseTo(1800, -1);
  });

  it("a standing pause is still excluded", () => {
    const step = 15;
    const moving = (i: number) => 52.5 + (i * step * 3) / 111_195;
    const points: RunPoint[] = [];
    for (let i = 0; i <= 20; i++) points.push({ t: i * step * 1000, lat: moving(i), lon: 13.4 });
    // Stand still for 5 minutes at the same spot (a few metres of drift), then carry on.
    const standAt = moving(20);
    points.push({ t: 20 * step * 1000 + 300_000, lat: standAt + 0.00001, lon: 13.4 });
    for (let i = 21; i <= 40; i++) {
      points.push({ t: i * step * 1000 + 300_000, lat: moving(i) + 0.00001, lon: 13.4 });
    }
    const s = summarizeRun(points);
    // 40 intervals of 15 s minus the 300 s standing interval: the pause adds no time.
    expect(s.durationS).toBeLessThan(40 * step + 1);
    expect(s.durationS).toBeGreaterThan(38 * step - 1);
    expect(s.distanceM).toBeGreaterThan(40 * step * 3 * 0.9);
    expect(s.distanceM).toBeLessThan(40 * step * 3 * 1.05);
  });

  describe("long gaps", () => {
    const M_PER_DEG = 111_195;
    /** Fixes every `stepS` along a line north at `mps`, from index a to b, starting at (t0, m0). */
    const leg = (t0: number, m0: number, mps: number, stepS: number, seconds: number): RunPoint[] =>
      Array.from({ length: Math.floor(seconds / stepS) + 1 }, (_, i) => ({
        t: t0 + i * stepS * 1000,
        lat: 52.5 + (m0 + i * stepS * mps) / M_PER_DEG,
        lon: 13.4,
      }));
    const T0 = 1_700_000_000_000;

    it("a 20 min pause then a jump of 5 km adds neither distance nor time", () => {
      const before = leg(T0, 0, 3, 1, 300);
      const lastT = before[before.length - 1]!.t;
      const after = leg(lastT + 1_200_000, 300 * 3 + 5000, 3, 1, 300);
      const s = summarizeRun([...before, ...after]);
      expect(s.distanceM).toBeGreaterThan(1750);
      expect(s.distanceM).toBeLessThan(1850);
      expect(s.durationS).toBeCloseTo(598, -1);
    });

    it("a 1 h gap at 2 m/s is a pause, whatever the smoothing does to the jump", () => {
      const before = leg(T0, 0, 3, 1, 300);
      const lastT = before[before.length - 1]!.t;
      const after = leg(lastT + 3_600_000, 900 + 7200, 3, 1, 300);
      const s = summarizeRun([...before, ...after]);
      expect(s.distanceM).toBeLessThan(1850);
      expect(s.durationS).toBeCloseTo(598, -1);
    });

    it.each([15, 60])("a track sampled every %i s keeps its distance", (stepS) => {
      const s = summarizeRun(leg(T0, 0, 3, stepS, 1800));
      expect(s.distanceM).toBeGreaterThan(5300);
      expect(s.distanceM).toBeLessThan(5500);
      expect(s.durationS).toBeCloseTo(1800, -1);
    });

    it("a 90 s tunnel gap at running speed counts as movement", () => {
      const before = leg(T0, 0, 3, 1, 300);
      const lastT = before[before.length - 1]!.t;
      const after = leg(lastT + 90_000, 900 + 270, 3, 1, 300);
      const s = summarizeRun([...before, ...after]);
      expect(s.distanceM).toBeGreaterThan(2000);
      expect(s.durationS).toBeGreaterThan(680);
    });
  });

  it("returns null avgHr when no points carry HR", () => {
    const points = fixtureRun().map(({ hr: _hr, ...rest }) => rest);
    expect(summarizeRun(points).avgHr).toBeNull();
  });
});

describe("pathDistanceM", () => {
  it("returns 0 for fewer than 2 points", () => {
    expect(pathDistanceM([])).toBe(0);
    expect(pathDistanceM([{ lat: 52.5, lon: 13.4 }])).toBe(0);
  });

  it("sums haversine distance over consecutive waypoints", () => {
    const points = [
      { lat: 52.4732, lon: 13.4021 },
      { lat: 52.475, lon: 13.4021 },
      { lat: 52.475, lon: 13.405 },
    ];
    const total = pathDistanceM(points);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeCloseTo(
      haversineM(points[0]!, points[1]!) + haversineM(points[1]!, points[2]!),
      3,
    );
  });
});

describe("elevationGainFrom", () => {
  it("returns null when no point carries elevation", () => {
    expect(elevationGainFrom([{}, {}])).toBeNull();
  });

  it("sums only positive deltas between consecutive points", () => {
    const gain = elevationGainFrom([{ ele: 10 }, { ele: 15 }, { ele: 12 }, { ele: 20 }]);
    expect(gain).toBe(5 + 8); // 10->15 (+5), 15->12 (skip, descent), 12->20 (+8)
  });

  it("treats a missing ele on either side of a pair as a gap, not a drop", () => {
    const gain = elevationGainFrom([{ ele: 10 }, {}, { ele: 20 }]);
    expect(gain).toBe(0);
  });
});
