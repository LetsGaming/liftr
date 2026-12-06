import { describe, expect, it } from "vitest";
import { ratchetPeak, resolveRank, ordinal, type PeakSnapshot, type StandardThreshold, type Tier } from "@liftr/shared";
import { replayHistory, type ScoredEntry } from "~server/services/rankAlgorithm.js";

const thresholds: StandardThreshold[] = [
  { tier: "apprentice", division: 3, threshold: 0.5, trust: "real" },
  { tier: "apprentice", division: 2, threshold: 0.8, trust: "real" },
  { tier: "athlete", division: 3, threshold: 1.1, trust: "real" },
  { tier: "apex", division: 1, threshold: 2, trust: "real" },
];

interface Raw {
  id: string;
  at: Date;
  load: number;
  /** Share of the bodyweight that is part of the load, so that a weight change reorders sets. */
  leverage: number;
  multiplier: number;
}

interface Session {
  sets: Raw[];
  multiplier: number;
  kg: number;
}

const score = (raw: Raw, kg: number): ScoredEntry => ({
  id: raw.id,
  at: raw.at,
  multiplier: raw.multiplier,
  value: (raw.leverage * kg + raw.load) / kg,
  metric: raw.leverage * kg + raw.load,
});

const position = (band: { tier: Tier; division: number; lp: number }) => ordinal(band.tier, band.division) * 100 + band.lp;
const day = (at: Date) => at.toISOString().slice(0, 10);

/** The replay written out in full: every step scores and scans the whole history again. */
function naiveReplay(sessions: Session[]) {
  let recordMetric = -Infinity;
  let peak: PeakSnapshot | null = null;
  const rankUps: { id: string; metric: number; tier: Tier; division: number }[] = [];
  const records: { id: string; metric: number }[] = [];
  const stronger = (a: ScoredEntry | undefined, b: ScoredEntry) =>
    !a || b.value > a.value || (b.value === a.value && b.at > a.at) ? b : a;

  for (let count = 1; count <= sessions.length; count++) {
    const { kg, multiplier } = sessions[count - 1]!;
    const entries = sessions.slice(0, count).flatMap((s) => s.sets.map((raw) => score(raw, kg)));
    const best = entries.filter((e) => e.multiplier >= 0.3).reduce<ScoredEntry | undefined>(stronger, undefined);
    if (best && multiplier >= 0.3) {
      const dailyBest = new Map<string, number>();
      for (const e of entries.filter((x) => x.multiplier >= 0.3)) {
        dailyBest.set(day(e.at), Math.max(dailyBest.get(day(e.at)) ?? -Infinity, e.value));
      }
      const rank = resolveRank(best.value, thresholds);
      const corroborated = [...dailyBest].some(
        ([key, value]) => key !== day(best.at) && position(resolveRank(value, thresholds)) >= position(rank),
      );
      const next: PeakSnapshot | null = ratchetPeak(
        { tier: rank.tier, division: rank.division, lp: rank.lp, e1rm: best.metric },
        best.at.getTime(),
        peak,
        corroborated,
      );
      if (next && (!peak || peak.tier !== next.tier || peak.division !== next.division)) {
        rankUps.push({ id: best.id, metric: best.metric, tier: next.tier, division: next.division });
      }
      peak = next;
    }
    const record = entries.filter((e) => e.multiplier >= 0.5).reduce<ScoredEntry | undefined>(stronger, undefined);
    if (multiplier >= 0.5 && record && record.metric > recordMetric) {
      recordMetric = record.metric;
      records.push({ id: record.id, metric: record.metric });
    }
  }
  return { peak, rankUps, records };
}

/** Seeded, so that a failure can be reproduced. */
function randomHistory(seed: number): Session[] {
  let state = seed;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const pick = <T>(values: T[]) => values[Math.floor(random() * values.length)]!;
  const start = Date.UTC(2025, 0, 1, 12);
  let kg = 80;
  let id = 0;
  return Array.from({ length: 5 + Math.floor(random() * 60) }, (_, index) => {
    if (random() < 0.25) kg = pick([60, 75, 80, 81, 95]);
    const multiplier = pick([1, 1, 1, 1, 0.4, 0.05]);
    const sets = Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({
      id: `set-${++id}`,
      // Several sessions per day and sets from earlier days both occur.
      at: new Date(start + (Math.floor(index / 2) - (random() < 0.1 ? 3 : 0)) * 86_400_000 + id * 1000),
      // Few distinct loads give ties and values below the first threshold.
      load: pick([10, 20, 39.9, 40, 41, 60, 90, 90, 130, 200]) + (random() < 0.3 ? index / 4 : 0),
      leverage: seed % 3 === 0 ? 0.64 : 0,
      multiplier,
    }));
    return { sets, multiplier, kg };
  });
}

describe("replayHistory", () => {
  it("gives the same peak, rank-ups and records as a replay that rescans everything", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const sessions = randomHistory(seed);
      const result = replayHistory(sessions, score, thresholds);
      expect(
        {
          peak: result.peak,
          rankUps: result.rankUps.map((u) => ({
            id: u.entry.id,
            metric: u.entry.metric,
            tier: u.tier,
            division: u.division,
          })),
          records: result.records.map((r) => ({ id: r.id, metric: r.metric })),
        },
        `seed ${seed}`,
      ).toEqual(naiveReplay(sessions));
    }
  });
});
