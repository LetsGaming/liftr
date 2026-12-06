import type { SetKind } from "@liftr/shared";
import { exercises, mesocycles, routineExercises, routines, type LiftrDb } from "@liftr/db";
import { and, eq, inArray, or, isNull } from "drizzle-orm";
import type { DbClient } from "./dbClient.js";

export interface SetTarget {
  reps: number;
  weightKg: number | null;
  kind?: SetKind;
}

export interface RoutineExerciseInput {
  exerciseId: string;
  orderIndex: number;
  targetSets: SetTarget[];
  supersetGroup?: number | null;
  restBetweenSetsSeconds?: number | null;
  restAfterExerciseSeconds?: number | null;
}

/** `targetSets`/`weekPercents` are stored as JSON text columns: parsing them here, at the
 *  repository edge, is what keeps every caller working with the real domain shape (a real
 *  array) instead of each one having to remember to `JSON.parse` a string column itself
 *  (data-persistence.md: "map storage shapes to clean domain types at the repository edge"). */
export async function findActiveRoutinesWithExercises(db: LiftrDb, userId: string) {
  const rows = await db.query.routines.findMany({
    where: (r, { isNull, and: andOp, eq: eqOp }) => andOp(eqOp(r.userId, userId), isNull(r.archivedAt)),
    with: { routineExercises: { with: { exercise: true } } },
    orderBy: (r, { asc }) => asc(r.orderIndex),
  });

  return rows.map((r) => ({
    ...r,
    routineExercises: r.routineExercises.map((re) => ({
      ...re,
      targetSets: JSON.parse(re.targetSets) as SetTarget[],
    })),
  }));
}

/** `mesocycles` has no `user_id` of its own (child-via-parent, one-to-one with `routines`): the
 *  caller must already have resolved `routineIds` from `findActiveRoutinesWithExercises` (or
 *  another userId-scoped routine lookup), so ownership is inherited from that set of ids. */
export async function findMesocyclesByRoutineIds(db: LiftrDb, routineIds: string[]) {
  if (routineIds.length === 0) return [];
  const rows = await db.query.mesocycles.findMany({ where: inArray(mesocycles.routineId, routineIds) });
  return rows.map((m) => ({ ...m, weekPercents: JSON.parse(m.weekPercents) as number[] }));
}

export function insertRoutineSync(db: DbClient, userId: string, name: string, orderIndex: number) {
  const routine = db.insert(routines).values({ userId, name, orderIndex }).returning().get();
  if (!routine) throw new Error("routine insert failed");
  return routine;
}

export async function insertRoutine(db: LiftrDb, userId: string, name: string, orderIndex: number) {
  return insertRoutineSync(db, userId, name, orderIndex);
}

export function insertRoutineExercisesSync(db: DbClient, routineId: string, list: RoutineExerciseInput[]): void {
  if (list.length === 0) return;
  db.insert(routineExercises)
    .values(list.map((ex) => ({ ...ex, targetSets: JSON.stringify(ex.targetSets), routineId })))
    .run();
}

export async function insertRoutineExercises(db: LiftrDb, routineId: string, list: RoutineExerciseInput[]) {
  insertRoutineExercisesSync(db, routineId, list);
}

/** The subset of `ids` the user may put in a routine: catalog exercises and the user's own custom
 *  ones. A custom row with no recorded creator predates per-user ownership and stays usable. */
export function findUsableExerciseIds(db: DbClient, userId: string, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = db
    .select({ id: exercises.id })
    .from(exercises)
    .where(
      and(
        inArray(exercises.id, ids),
        or(eq(exercises.isCustom, false), eq(exercises.createdByUserId, userId), isNull(exercises.createdByUserId)),
      ),
    )
    .all();
  return new Set(rows.map((r) => r.id));
}

export function updateRoutineMeta(db: DbClient, userId: string, id: string, patch: { name?: string; orderIndex?: number }) {
  return db.update(routines).set(patch).where(and(eq(routines.userId, userId), eq(routines.id, id)));
}

export function deleteRoutineExercises(db: DbClient, routineId: string) {
  return db.delete(routineExercises).where(eq(routineExercises.routineId, routineId));
}

export function archiveRoutine(db: LiftrDb, userId: string, id: string) {
  return db.update(routines).set({ archivedAt: new Date() }).where(and(eq(routines.userId, userId), eq(routines.id, id)));
}

export function findRoutineById(db: DbClient, userId: string, id: string) {
  return db.query.routines.findFirst({ where: and(eq(routines.userId, userId), eq(routines.id, id)) });
}
