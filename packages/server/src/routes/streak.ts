import { z } from "zod";
import { computeStreak, creditedDay, localDateSchema, utcDateString } from "@liftr/shared";
import type { AppDb } from "../db.js";
import { findAllStreakDates } from "../repositories/streakRepository.js";
import { readJsonSetting } from "../repositories/settingsRepository.js";
import type { ZodFastifyInstance } from "../types.js";
import type { Profile } from "./settings.js";

const streakQuery = z.object({ date: localDateSchema });
const streakResponse = z.object({ streak: z.number(), tokensRemaining: z.number() });

/** GET /api/streak: current streak and the rest days left this week, from @liftr/shared's
 *  computeStreak and the workoutsPerWeek of the onboarding profile. `date` is the client's local
 *  day. */
export function registerStreakRoutes(app: ZodFastifyInstance, db: AppDb) {
  app.get("/api/streak", { schema: { querystring: streakQuery, response: { 200: streakResponse } } }, async (req) => {
    const [dates, profile] = await Promise.all([
      findAllStreakDates(db, req.userId),
      readJsonSetting<Profile>(db, req.userId, "profile"),
    ]);
    const now = new Date();
    const stated = req.query.date;
    // Without a usable date: activity dates are local days, and east of UTC one can already be
    // tomorrow here.
    const tomorrow = utcDateString(now, 1);
    const guessed = dates.has(tomorrow) ? tomorrow : utcDateString(now);
    const today = stated !== undefined && creditedDay(stated, now) === stated ? stated : guessed;
    return computeStreak(dates, new Date(`${today}T12:00:00Z`), profile?.workoutsPerWeek);
  });
}
