import { describe, expect, it } from "vitest";
import { bandOn, computeRankCore } from "~server/services/rankAlgorithm.js";
import { ordinal, type StandardThreshold } from "@liftr/shared";

/** A flat, evenly-spaced threshold ladder simple enough to reason about by hand: one division per
 *  tier, threshold == division number * 10 (initiate=10 ... apex=90), so `resolveRank` and the
 *  decay math stay easy to verify without needing the real anchor tables. */
const THRESHOLDS: StandardThreshold[] = [
  { tier: "initiate", division: 1, threshold: 10, trust: "real" },
  { tier: "apprentice", division: 1, threshold: 20, trust: "real" },
  { tier: "trainee", division: 1, threshold: 30, trust: "real" },
  { tier: "athlete", division: 1, threshold: 40, trust: "real" },
  { tier: "lifter", division: 1, threshold: 50, trust: "real" },
  { tier: "advanced", division: 1, threshold: 60, trust: "real" },
  { tier: "elite", division: 1, threshold: 70, trust: "real" },
  { tier: "expert", division: 1, threshold: 80, trust: "real" },
  { tier: "apex", division: 1, threshold: 90, trust: "real" },
];

function baseParams(overrides: Partial<Parameters<typeof computeRankCore>[0]> = {}) {
  return {
    thresholds: THRESHOLDS,
    dailyBest: new Map<string, number>([["2024-01-01", 80]]),
    bestValue: 80,
    peakMetricValue: 80,
    bestDayKey: "2024-01-01",
    bestAchievedAtMs: Date.parse("2024-01-01"),
    storedPeak: null,
    previousCurrentBand: null,
    peakEligible: true,
    plausibilityMultiplier: 1,
    newTraining: false,
    ...overrides,
  };
}

describe("computeRankCore: uncorroborated bands", () => {
  it("with no corroborating day, stores the plain resolved band", () => {
    const result = computeRankCore(baseParams());
    expect(result.peak).toBeNull();
    expect(result.currentBand).toEqual({ tier: "expert", division: 1, lp: 0 });
  });

  const row = {
    ...computeRankCore(baseParams()).currentBand,
    peakTier: null,
    peakDivision: null,
    peakLp: null,
    lastTrainedAt: new Date("2024-01-01"),
  };
  const positionOf = (b: { tier: import("@liftr/shared").Tier; division: number; lp: number }) =>
    ordinal(b.tier, b.division) * 100 + b.lp;
  const daysLater = (days: number) => new Date(row.lastTrainedAt.getTime() + days * 86_400_000);

  it("an uncorroborated band still ages once past the decay grace period", () => {
    // Without this, one outlier that never becomes a peak would show forever.
    expect(positionOf(bandOn(row, daysLater(40)))).toBeLessThan(positionOf(row));
  });

  it("within the grace period, an uncorroborated band does not move at all", () => {
    expect(bandOn(row, daysLater(21))).toEqual(bandOn(row, daysLater(0)));
  });

  it("corroborating on a second day still establishes a real peak and stops the free-floating decay", () => {
    const params = baseParams({
      dailyBest: new Map([
        ["2024-01-01", 80],
        ["2024-01-02", 80],
      ]),
    });
    const result = computeRankCore(params);
    expect(result.peak).not.toBeNull();
    expect(result.peak?.tier).toBe("expert");
  });
});
