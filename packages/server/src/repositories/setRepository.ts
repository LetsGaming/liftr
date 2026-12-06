import { and, eq } from "drizzle-orm";
import { deletedSets, sets } from "@liftr/db";
import type { DbClient } from "./dbClient.js";

export function findSetByClientId(db: DbClient, userId: string, clientId: string) {
  return db.query.sets.findFirst({ where: and(eq(sets.userId, userId), eq(sets.clientId, clientId)) });
}

export interface NewSet {
  workoutExerciseId: string;
  setIndex: number;
  weightKg: number | null;
  reps: number;
  rpe?: number | null;
  kind: "normal" | "warmup" | "failure" | "dropset";
  isWarmup: boolean;
  notes?: string | null;
  loggedAt: Date;
  clientId: string;
}

export function insertSet(db: DbClient, userId: string, values: NewSet) {
  const row = db
    .insert(sets)
    .values({ ...values, userId })
    .returning()
    .get();
  if (!row) throw new Error("set insert failed");
  return row;
}

export function deleteSetById(db: DbClient, userId: string, id: string) {
  return db.delete(sets).where(and(eq(sets.userId, userId), eq(sets.id, id)));
}

export function markSetDeleted(db: DbClient, userId: string, workoutId: string, setClientId: string) {
  return db.insert(deletedSets).values({ userId, workoutId, setClientId }).onConflictDoNothing();
}

export function isSetDeleted(db: DbClient, userId: string, setClientId: string): boolean {
  return db.select({ id: deletedSets.setClientId }).from(deletedSets).where(and(eq(deletedSets.userId, userId), eq(deletedSets.setClientId, setClientId))).get() !== undefined;
}
