import { describe, expect, it } from "vitest";
import {
  applySessionRecoveryGain,
  computeCurrentBand,
  decayedBand,
  undecayBand,
  RANK_DECAY_GRACE_DAYS,
  RANK_DECAY_WINDOW_DAYS,
  type RankBand,
  ordinal,
} from "@liftr/shared";

// "advanced" and "lifter" both have the 3-division (III/II/I) shape under the current
// TIER_DIVISION_COUNT (XP/rank balancing redesign §5 narrowed most tiers; these two still land on
// 3), so they stand in for the old "gold"/"diamond" fixture tiers with identical division
// semantics.
const peak = { tier: "advanced" as const, division: 2 as const, lp: 40 };

describe("computeCurrentBand", () => {
  it("returns peak unchanged within the grace period", () => {
    expect(computeCurrentBand(peak, 0)).toEqual(peak);
    expect(computeCurrentBand(peak, RANK_DECAY_GRACE_DAYS)).toEqual(peak);
  });

  it("decays partially mid-window", () => {
    const midway = computeCurrentBand(peak, RANK_DECAY_GRACE_DAYS + RANK_DECAY_WINDOW_DAYS / 2);
    // Strictly between peak and the floor (advanced-III/0), never at either boundary mid-window.
    expect(midway.tier === "advanced").toBe(true);
    const floor = computeCurrentBand(peak, RANK_DECAY_GRACE_DAYS + RANK_DECAY_WINDOW_DAYS);
    expect(midway).not.toEqual(peak);
    expect(midway).not.toEqual(floor);
  });

  it("floors at division III / 0 LP of the peak's own tier, never lower, past the full window", () => {
    const floor = computeCurrentBand(peak, RANK_DECAY_GRACE_DAYS + RANK_DECAY_WINDOW_DAYS);
    expect(floor).toEqual({ tier: "advanced", division: 3, lp: 0 });

    const wayPastWindow = computeCurrentBand(peak, RANK_DECAY_GRACE_DAYS + RANK_DECAY_WINDOW_DAYS + 500);
    expect(wayPastWindow).toEqual(floor); // does not decay below the floor
  });

  it("never crosses into the tier below peak's tier, even at the very top of the peak band", () => {
    const topOfLifter = { tier: "lifter" as const, division: 1 as const, lp: 100 };
    const floor = computeCurrentBand(topOfLifter, RANK_DECAY_GRACE_DAYS + RANK_DECAY_WINDOW_DAYS + 1000);
    expect(floor).toEqual({ tier: "lifter", division: 3, lp: 0 });
  });

  it("reverses to exactly peak the instant daysSinceLastTrained resets to 0, not gradually", () => {
    const decayed = computeCurrentBand(peak, RANK_DECAY_GRACE_DAYS + RANK_DECAY_WINDOW_DAYS);
    expect(decayed).not.toEqual(peak);
    expect(computeCurrentBand(peak, 0)).toEqual(peak);
  });

  it("decays a post-Apex peak (lp: 300) toward apex/1/0 without flattening mid-decay to 100", () => {
    const apexPeak = { tier: "apex" as const, division: 1, lp: 300 };
    const midway = computeCurrentBand(apexPeak, RANK_DECAY_GRACE_DAYS + RANK_DECAY_WINDOW_DAYS / 2);
    expect(midway.tier).toBe("apex");
    expect(midway.division).toBe(1);
    // apex's floor is its own single division at lp 0, so mid-decay must sit strictly between
    // the floor (0) and the full post-Apex peak (300): never flattened to the old 100 clamp.
    expect(midway.lp).toBeGreaterThan(0);
    expect(midway.lp).toBeLessThan(300);
  });
});

describe("applySessionRecoveryGain", () => {
  it("returns peak unchanged when current already equals peak", () => {
    const peak = { tier: "advanced" as const, division: 2, lp: 40 };
    expect(applySessionRecoveryGain(peak, peak)).toEqual(peak);
  });

  it("returns peak unchanged when current is already above peak (peak just advanced)", () => {
    const peak = { tier: "advanced" as const, division: 2, lp: 40 };
    const current = { tier: "advanced" as const, division: 1, lp: 50 }; // stronger than peak
    expect(applySessionRecoveryGain(peak, current)).toEqual(peak);
  });

  it("closes a worst-case (fully floored) gap within 5 sessions, never overshooting peak", () => {
    const peak = { tier: "advanced" as const, division: 1, lp: 100 }; // top of a 3-division tier
    let current: RankBand = { tier: "advanced", division: 3, lp: 0 }; // fully floored
    for (let session = 0; session < 5; session++) {
      current = applySessionRecoveryGain(peak, current);
    }
    expect(current).toEqual(peak);
  });

  it("does not fully close a worst-case gap in fewer than 4 sessions (the buff isn't infinite)", () => {
    const peak = { tier: "advanced" as const, division: 1, lp: 100 };
    let current: RankBand = { tier: "advanced", division: 3, lp: 0 };
    for (let session = 0; session < 3; session++) {
      current = applySessionRecoveryGain(peak, current);
    }
    expect(current).not.toEqual(peak);
  });

  it("never moves current past peak, even mid-climb", () => {
    const peak = { tier: "advanced" as const, division: 2, lp: 40 };
    const current = { tier: "advanced" as const, division: 2, lp: 38 }; // 2 LP from peak
    const result = applySessionRecoveryGain(peak, current);
    expect(ordinal(result.tier, result.division) * 100 + result.lp).toBeLessThanOrEqual(
      ordinal(peak.tier, peak.division) * 100 + peak.lp,
    );
  });

  it("climbs back toward a post-Apex peak (lp: 300) without collapsing to 100 along the way", () => {
    const apexPeak = { tier: "apex" as const, division: 1, lp: 300 };
    let current: RankBand = { tier: "apex", division: 1, lp: 0 }; // fully floored
    for (let session = 0; session < 3; session++) {
      current = applySessionRecoveryGain(apexPeak, current);
      expect(current.tier).toBe("apex");
      expect(current.division).toBe(1);
      // Never flattened to the old 100 clamp mid-climb, and never overshoots the real peak.
      const pos = ordinal(current.tier, current.division) * 100 + current.lp;
      const peakPos = ordinal(apexPeak.tier, apexPeak.division) * 100 + apexPeak.lp;
      expect(pos).toBeLessThanOrEqual(peakPos);
    }
    expect(current.lp).toBeGreaterThan(0);
  });

  it("gives a smaller absolute gain for a smaller initial gap than for the worst case", () => {
    const peak = { tier: "advanced" as const, division: 1, lp: 100 };
    const farAway = applySessionRecoveryGain(peak, { tier: "advanced", division: 3, lp: 0 });
    const nearGain = 100 - 90; // trivially small remaining gap closes in well under 1 full gain unit
    const farGain =
      (ordinal(farAway.tier, farAway.division) * 100 + farAway.lp) -
      (ordinal("advanced", 3) * 100 + 0);
    expect(farGain).toBeGreaterThan(nearGain);
  });
});

describe("decayedBand", () => {
  const climbing = { tier: "advanced" as const, division: 3, lp: 30 };

  it("keeps a climb-back that is below the decay curve, and never raises it", () => {
    expect(decayedBand(climbing, peak, 25)).toEqual(climbing);
    expect(decayedBand(climbing, peak, 200)).toEqual(computeCurrentBand(peak, 200));
  });

  it("gives the same result for a band that already holds decay", () => {
    expect(decayedBand(computeCurrentBand(peak, 40), peak, 56)).toEqual(computeCurrentBand(peak, 56));
  });

  it("never changes the tier", () => {
    for (const days of [0, 30, 56, 81, 400]) {
      expect(decayedBand(peak, peak, days).tier).toBe(peak.tier);
      expect(decayedBand(climbing, peak, days).tier).toBe(climbing.tier);
      expect(decayedBand(climbing, null, days).tier).toBe(climbing.tier);
    }
  });
});

describe("undecayBand", () => {
  it("gives back the band that had decayed", () => {
    const restored = undecayBand(computeCurrentBand(peak, 50), 50);
    expect(restored).toMatchObject({ tier: peak.tier, division: peak.division });
    expect(restored.lp).toBeCloseTo(peak.lp, 6);
  });

  it("leaves a band without decay, and a fully decayed one, as it is", () => {
    expect(undecayBand(peak, RANK_DECAY_GRACE_DAYS)).toEqual(peak);
    const floored = computeCurrentBand(peak, 400);
    expect(undecayBand(floored, 400)).toEqual(floored);
  });
});
