import type { LiftrDb } from "@liftr/db";
import { NotFoundError, UnknownExerciseError } from "../lib/errors.js";
import {
  deleteRoutineExercises,
  findRoutineById,
  findUsableExerciseIds,
  insertRoutineExercisesSync,
  insertRoutineSync,
  updateRoutineMeta,
  type RoutineExerciseInput,
} from "../repositories/routineRepository.js";

/** Rejects the whole write before it starts when one id is unknown or belongs to another user's
 *  custom exercise. One query for all ids. */
function assertUsableExercises(db: LiftrDb, userId: string, list: RoutineExerciseInput[]): void {
  const ids = [...new Set(list.map((ex) => ex.exerciseId))];
  const usable = findUsableExerciseIds(db, userId, ids);
  if (ids.some((id) => !usable.has(id))) throw new UnknownExerciseError();
}

// The transaction callbacks stay synchronous: better-sqlite3 commits when the callback returns,
// so an awaited statement would run outside of it.
export function createRoutine(
  db: LiftrDb,
  userId: string,
  input: { name: string; orderIndex: number; exercises: RoutineExerciseInput[] },
) {
  assertUsableExercises(db, userId, input.exercises);
  return db.transaction((tx) => {
    const routine = insertRoutineSync(tx, userId, input.name, input.orderIndex);
    insertRoutineExercisesSync(tx, routine.id, input.exercises);
    return routine;
  });
}

export async function updateRoutine(
  db: LiftrDb,
  userId: string,
  id: string,
  patch: { name?: string; orderIndex?: number; exercises?: RoutineExerciseInput[] },
): Promise<void> {
  const existing = await findRoutineById(db, userId, id);
  if (!existing) throw new NotFoundError();
  if (patch.exercises) assertUsableExercises(db, userId, patch.exercises);
  const { exercises } = patch;
  db.transaction((tx) => {
    if (patch.name !== undefined || patch.orderIndex !== undefined) {
      updateRoutineMeta(tx, userId, id, { name: patch.name, orderIndex: patch.orderIndex }).run();
    }
    if (exercises !== undefined) {
      deleteRoutineExercises(tx, id).run();
      insertRoutineExercisesSync(tx, id, exercises);
    }
  });
}
