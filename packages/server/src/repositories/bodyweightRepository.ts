import { and, asc, desc, eq, sql } from "drizzle-orm";
import { bodyweightLogs, type LiftrDb } from "@liftr/db";
import type { DbClient } from "./dbClient.js";

/** All bodyweight queries (data-persistence.md: "all queries live in a repository/data
 *  module"): routes and rankEngine.ts's `getCurrentBodyweightKg` call these, never Drizzle
 *  directly. */
/** Nothing prevents two rows for one day (older databases). The row written later is the one
 *  that counts: `rowid` grows with every insert, and the random `id` does not say which is newer. */
const newestFirst = [desc(bodyweightLogs.date), sql`rowid desc`];
const oldestFirst = [asc(bodyweightLogs.date), sql`rowid asc`];

export function findRecentBodyweightLogs(db: LiftrDb, userId: string, limit = 60) {
  return db.query.bodyweightLogs.findMany({ where: eq(bodyweightLogs.userId, userId), orderBy: newestFirst, limit });
}

export function findLatestBodyweightLog(db: DbClient, userId: string) {
  return db.query.bodyweightLogs.findFirst({ where: eq(bodyweightLogs.userId, userId), orderBy: newestFirst });
}

export function findAllBodyweightLogs(db: DbClient, userId: string) {
  return db.query.bodyweightLogs.findMany({ where: eq(bodyweightLogs.userId, userId), orderBy: oldestFirst });
}

/** Upsert-by-date: logging twice on the same day corrects that day's entry rather than
 *  duplicating. Shared by the direct bodyweight route and the onboarding profile save
 *  (settings.ts's "current weight" question) so both go through one write path: a second,
 *  independent insert path could drift (e.g. forgetting the upsert-by-date behavior). */
export async function upsertBodyweightLog(db: LiftrDb, userId: string, date: string, weightKg: number) {
  // One synchronous transaction: nothing else can write between the read and the write.
  return db.transaction((tx) => {
    const existing = tx
      .select({ id: bodyweightLogs.id })
      .from(bodyweightLogs)
      .where(and(eq(bodyweightLogs.userId, userId), eq(bodyweightLogs.date, date)))
      .orderBy(...newestFirst)
      .limit(1)
      .get();
    if (existing) {
      return tx.update(bodyweightLogs).set({ weightKg }).where(eq(bodyweightLogs.id, existing.id)).returning().get();
    }
    return tx.insert(bodyweightLogs).values({ userId, date, weightKg }).returning().get();
  });
}
