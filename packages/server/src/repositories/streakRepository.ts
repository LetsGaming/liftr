import { eq } from "drizzle-orm";
import { streaks } from "@liftr/db";
import type { DbClient } from "./dbClient.js";

export function findAllStreakDates(db: DbClient, userId: string): Set<string> {
  const rows = db.select({ date: streaks.date }).from(streaks).where(eq(streaks.userId, userId)).all();
  return new Set(rows.map((r) => r.date));
}

/** Idempotent: a date already credited for this activity kind is a no-op, not a duplicate:
 *  both `services/syncService.ts` (finish_workout) and `services/runImportService.ts` (every
 *  run-creation path) credit through this one function. */
export function creditStreak(db: DbClient, userId: string, date: string, kind: "workout" | "run") {
  return db.insert(streaks).values({ userId, date, kind }).onConflictDoNothing();
}
