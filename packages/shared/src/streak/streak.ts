/**
 * Streak: the number of active days since the last week that had too many rest days. Computed fresh
 * from the activity dates on every read, so it is always consistent with what is logged. The exact
 * rules are in docs/concepts/xp-and-streaks.md.
 */
export interface StreakResult {
  streak: number;
  /** Rest days that the current week still allows, never more than it has days left. */
  tokensRemaining: number;
}

const DEFAULT_WORKOUTS_PER_WEEK = 3;
const DAY_MS = 86_400_000;

/** Days since 1970-01-01, or NaN for an unreadable date. */
function dayNumber(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / DAY_MS;
}

/** ISO weeks start on Monday, and day 0 was a Thursday. */
function weekNumber(day: number): number {
  return Math.floor((day + 3) / 7);
}

/** `now` counts as its UTC calendar day. Pass noon UTC of the day that "today" stands for. */
export function computeStreak(activityDates: Set<string>, now: Date = new Date(), workoutsPerWeek?: number): StreakResult {
  const perWeek = workoutsPerWeek && workoutsPerWeek > 0 ? workoutsPerWeek : DEFAULT_WORKOUTS_PER_WEEK;
  const allowance = Math.max(0, 7 - perWeek);
  const today = Math.floor(now.getTime() / DAY_MS);
  const activeDays = [...activityDates]
    .map(dayNumber)
    .filter((d) => d <= today)
    .sort((a, b) => a - b);

  let streak = 0;
  let week = 0;
  let restInWeek = 0;
  let previous = 0;

  // Rest days count only while a streak runs, so the days before a start never cost anything.
  function rest(from: number, to: number) {
    if (streak === 0) return;
    // A longer gap holds more rest days than any week allows. This also bounds the loop.
    if (to - from + 1 > 2 * allowance) {
      streak = 0;
      return;
    }
    for (let d = from; d <= to; d++) {
      if (weekNumber(d) !== week) {
        week = weekNumber(d);
        restInWeek = 0;
      }
      if (++restInWeek > allowance) {
        streak = 0;
        return;
      }
    }
  }

  for (const day of activeDays) {
    rest(previous + 1, day - 1);
    if (streak === 0 || weekNumber(day) !== week) {
      week = weekNumber(day);
      restInWeek = 0;
    }
    streak++;
    previous = day;
  }
  // Today is not over, so it is never a rest day.
  rest(previous + 1, today - 1);

  const used = streak > 0 && weekNumber(today) === week ? restInWeek : 0;
  // From today to Sunday, without today once it is trained.
  const daysLeft = (weekNumber(today) + 1) * 7 - 3 - today - (previous === today ? 1 : 0);
  return { streak, tokensRemaining: Math.min(allowance - used, daysLeft) };
}
