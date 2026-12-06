import { mesocycles, type LiftrDb } from "@liftr/db";
import { eq, sql } from "drizzle-orm";
import type { DbClient } from "./dbClient.js";

export interface Mesocycle {
  id: string;
  routineId: string;
  totalWeeks: number;
  currentWeek: number;
  weekPercents: number[];
  createdAt: Date;
}

function toDomain(row: typeof mesocycles.$inferSelect): Mesocycle {
  return { ...row, weekPercents: JSON.parse(row.weekPercents) as number[] };
}

export async function findMesocycleByRoutineId(db: LiftrDb, routineId: string): Promise<Mesocycle | null> {
  const row = await db.query.mesocycles.findFirst({ where: eq(mesocycles.routineId, routineId) });
  return row ? toDomain(row) : null;
}

export function deleteMesocycleForRoutine(db: DbClient, routineId: string) {
  return db.delete(mesocycles).where(eq(mesocycles.routineId, routineId));
}

export function insertMesocycleSync(db: DbClient, routineId: string, totalWeeks: number, weekPercents: number[]): Mesocycle {
  const row = db
    .insert(mesocycles)
    .values({ routineId, totalWeeks, currentWeek: 1, weekPercents: JSON.stringify(weekPercents) })
    .returning()
    .get();
  if (!row) throw new Error("mesocycle insert failed");
  return toDomain(row);
}

export async function insertMesocycle(db: LiftrDb, routineId: string, totalWeeks: number, weekPercents: number[]): Promise<Mesocycle> {
  return insertMesocycleSync(db, routineId, totalWeeks, weekPercents);
}

export async function updateMesocycleCurrentWeek(db: LiftrDb, routineId: string, currentWeek: number): Promise<Mesocycle> {
  const [row] = await db.update(mesocycles).set({ currentWeek }).where(eq(mesocycles.routineId, routineId)).returning();
  if (!row) throw new Error("mesocycle update failed");
  return toDomain(row);
}

/** One week forward, capped at `totalWeeks`. A routine without a cycle matches no row. */
export function incrementMesocycleWeek(db: DbClient, routineId: string) {
  return db
    .update(mesocycles)
    .set({ currentWeek: sql`min(${mesocycles.currentWeek} + 1, ${mesocycles.totalWeeks})` })
    .where(eq(mesocycles.routineId, routineId));
}
