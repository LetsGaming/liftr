import { z } from "zod";
import { computeStreak, utcDateString } from "@liftr/shared";
import type { AppDb } from "../db.js";
import { findAllStreakDates } from "../repositories/streakRepository.js";
import { readJsonSetting } from "../repositories/settingsRepository.js";
import type { ZodFastifyInstance } from "../types.js";
import type { Profile } from "./settings.js";

const streakResponse = z.object({ streak: z.number(), tokensRemaining: z.number() });

/** GET /api/streak: current streak and the rest days left this week, from @liftr/shared's
 *  computeStreak and the workoutsPerWeek of the onboarding profile. */
export function registerStreakRoutes(app: ZodFastifyInstance, db: AppDb) {
  app.get("/api/streak", { schema: { response: { 200: streakResponse } } }, async (req) => {
    const [dates, profile] = await Promise.all([
      findAllStreakDates(db, req.userId),
      readJsonSetting<Profile>(db, req.userId, "profile"),
    ]);
    // Activity dates are local days. East of UTC, one can already be tomorrow here.
    const tomorrow = utcDateString(new Date(), 1);
    const today = dates.has(tomorrow) ? tomorrow : utcDateString(new Date());
    return computeStreak(dates, new Date(`${today}T12:00:00Z`), profile?.workoutsPerWeek);
  });
}
