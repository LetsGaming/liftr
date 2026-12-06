import { describe, expect, it } from "vitest";
import { computeStreak } from "@liftr/shared";

const DAY_MS = 86_400_000;
/** 2026-06-01 is a Monday. Week 0 starts there; weekday 0 is Monday. */
function day(week: number, weekday: number): string {
  return new Date(Date.UTC(2026, 5, 1) + (week * 7 + weekday) * DAY_MS).toISOString().slice(0, 10);
}
const noon = (date: string) => new Date(`${date}T12:00:00Z`);
const MON = 0;
const TUE = 1;
const WED = 2;
const THU = 3;
const FRI = 4;
const SAT = 5;
const SUN = 6;

function monWedFri(...weeks: number[]): string[] {
  return weeks.flatMap((w) => [day(w, MON), day(w, WED), day(w, FRI)]);
}
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const streakOn = (dates: string[], today: string, perWeek?: number) => computeStreak(new Set(dates), noon(today), perWeek);

describe("computeStreak", () => {
  it("returns 0 with the full allowance when there is no activity at all", () => {
    expect(computeStreak(new Set(), noon(day(0, MON)), 3)).toEqual({ streak: 0, tokensRemaining: 4 });
  });

  it("Mon/Wed/Fri for 12 weeks at 3 per week gives 36", () => {
    expect(streakOn(monWedFri(...range(12)), day(11, SUN), 3).streak).toBe(36);
  });

  it("a perfect plan never breaks on any day of the 12 weeks", () => {
    const dates = monWedFri(...range(12));
    for (let i = 0; i < 12 * 7; i++) {
      const today = day(0, i);
      const done = dates.filter((d) => d <= today).length;
      expect(streakOn(dates, today, 3).streak, today).toBe(done);
    }
  });

  it("one empty week breaks the streak", () => {
    const dates = monWedFri(0, 1, 3);
    expect(streakOn(monWedFri(0, 1), day(3, MON), 3).streak).toBe(0);
    expect(streakOn(dates, day(3, SUN), 3).streak).toBe(3);
  });

  it("allows 7 minus workoutsPerWeek rest days in a week and breaks on the next one", () => {
    const dates = [day(0, MON), day(0, SAT)];
    expect(streakOn(dates, day(0, SUN), 3)).toEqual({ streak: 2, tokensRemaining: 0 });
    expect(streakOn([day(0, MON), day(0, SUN)], day(0, SUN), 3)).toEqual({ streak: 1, tokensRemaining: 0 });
  });

  it("refills the allowance on Monday", () => {
    // 4 rest days at the end of week 0, then 4 more at the start of week 1
    const dates = [day(0, WED), day(1, FRI)];
    expect(streakOn(dates, day(1, FRI), 3)).toEqual({ streak: 2, tokensRemaining: 0 });
    expect(streakOn([day(0, WED), day(1, SAT)], day(1, SAT), 3).streak).toBe(1);
  });

  it("treats an unset or zero workoutsPerWeek as 3", () => {
    for (const perWeek of [undefined, 0]) {
      expect(streakOn(monWedFri(...range(12)), day(11, SUN), perWeek)).toEqual({ streak: 36, tokensRemaining: 1 });
    }
  });

  it("allows no rest day at 7 per week or more", () => {
    const dates = [day(0, MON), day(0, TUE), day(0, THU)];
    for (const perWeek of [7, 14]) {
      expect(streakOn(dates, day(0, THU), perWeek)).toEqual({ streak: 1, tokensRemaining: 0 });
    }
  });

  it("does not count today without activity as a rest day", () => {
    expect(streakOn([day(0, MON), day(0, TUE)], day(0, WED), 7).streak).toBe(2);
  });

  it("does not count the days before the first activity in the first week", () => {
    expect(streakOn([day(0, FRI), day(0, SUN)], day(0, SUN), 5)).toEqual({ streak: 2, tokensRemaining: 0 });
    expect(streakOn([day(0, FRI)], day(0, SAT), 5)).toEqual({ streak: 1, tokensRemaining: 2 });
  });

  it("does not count the days before a restart in the week of the restart", () => {
    const dates = [day(0, MON), day(2, FRI), day(2, SUN)];
    expect(streakOn(dates, day(2, SUN), 5)).toEqual({ streak: 2, tokensRemaining: 0 });
  });

  it("keeps the streak in an unfinished week until its allowance is used up", () => {
    const dates = monWedFri(0);
    expect(streakOn(dates, day(1, FRI), 3)).toEqual({ streak: 3, tokensRemaining: 0 });
    expect(streakOn(dates, day(1, SAT), 3)).toEqual({ streak: 0, tokensRemaining: 2 });
  });

  it("never allows more rest days than the week has left", () => {
    // today is trained: only the days after it can still be rest days
    expect(streakOn([day(0, SAT)], day(0, SAT), 3).tokensRemaining).toBe(1);
    expect(streakOn([day(0, SUN)], day(0, SUN), 3).tokensRemaining).toBe(0);
    // today is not trained yet, so it can still be one
    expect(streakOn([day(0, SAT)], day(0, SUN), 3).tokensRemaining).toBe(1);
  });

  it("ignores activity dated after today", () => {
    expect(streakOn([day(0, MON), day(0, THU)], day(0, TUE), 3).streak).toBe(1);
  });

  it("handles a very old or unreadable activity date", () => {
    expect(streakOn(["0001-01-01", "+010000-01", day(0, MON)], day(0, MON), 3).streak).toBe(1);
  });
});
